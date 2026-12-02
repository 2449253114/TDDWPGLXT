/**
 * LEGACYPLAY-1 旧版播放前核对真实付款、每日上限的行为测试，本地 Node 直接运行，不连接数据库：
 *   node scripts/tests/legacyplay-1-paid-play.test.js
 *
 * 覆盖：
 * - common/paid-timeline.js 的 computePaidEnd：没有订单、2025-09-01 前后的充值赠送、多笔订单续期（含中间断开）、day_count 写错、
 *   不超过 vip_expire_date、秒级下单时间、不符合规则的订单整体失败；
 * - play-url-m3u8（v3）：没有付费订单、在付费期内、付费期已过但仍是会员、vip=false、非会员有免费次数、封禁与用户不存在
 *   （提示和顺序不变、不查订单）、订单不符合规则；
 * - 每日上限：第 150 次能播、第 151 次被挡并记被挡次数，跨北京时间零点重新计数，并发不超上限（含当天第一次的并发新建），
 *   取地址失败不计数，_timing 删除 30 天前的计数；
 * - app-photo-baidu 的全部路由逐个归类：发出播放地址的都经过核对或已停用，新增路由没归类时测试失败。
 *
 * 数据库用内存假库：每次读写前让出一次事件循环，使并发请求的读写交错；user-daily-play-counts 按 (day, user_id) 唯一。
 */
'use strict'

const assert = require('assert')
const path = require('path')
const Module = require('module')

const PHOTO = path.resolve(__dirname, '..', '..', 'uniCloud-aliyun/cloudfunctions/app-photo-baidu')

const DAY = 24 * 60 * 60 * 1000
/** 北京时间字符串（不带时区，如 '2026-12-02T10:00:00'）转毫秒时间戳。 */
const bj = (text) => Date.parse(`${text}+08:00`)
const NOW = bj('2026-12-02T10:00:00')
const PLAY_URL = 'https://example.com/a.m3u8'
const DENIED = '为防破解盗用，旧版已暂停播放，请更新到新版熊多多'
const LIMITED = '今天已播放 150 次，达到上限，请明天再看'
const DISABLED = '该播放方式已停用，请更新到最新版本后观看'

const tick = () => new Promise((resolve) => setImmediate(resolve))

/**
 * 内存假库，只实现被测代码用到的写法：where/doc 的 get、update（含 inc）、remove，以及 add。
 * 每次读写前先让出事件循环；单次 update 内部同步完成，等同数据库的单文档原子更新。
 */
function createDatabase(rows) {
	const tables = Object.fromEntries(Object.entries(rows).map(([name, docs]) => [name, docs.map((doc) => ({ ...doc }))]))
	const accessed = new Set()
	let nextId = 1
	const satisfies = (value, cond) => {
		if (cond && typeof cond === 'object') {
			if ('$gt' in cond) return value > cond.$gt
			if ('$gte' in cond) return value >= cond.$gte
			if ('$lt' in cond) return value < cond.$lt
			throw new Error(`假库不支持的条件 ${JSON.stringify(cond)}`)
		}
		return value === cond
	}
	const matches = (doc, where) => Object.entries(where).every(([field, cond]) => satisfies(doc[field], cond))
	const query = (name, where) => {
		const chain = {
			field: () => chain,
			limit: () => chain,
			get: async () => {
				await tick()
				return { data: tables[name].filter((doc) => matches(doc, where)).map((doc) => ({ ...doc })) }
			},
			update: async (data) => {
				await tick()
				const hits = tables[name].filter((doc) => matches(doc, where))
				for (const doc of hits) {
					for (const [field, value] of Object.entries(data)) {
						doc[field] = value && typeof value === 'object' && '$inc' in value ? (doc[field] || 0) + value.$inc : value
					}
				}
				return { updated: hits.length }
			},
			remove: async () => {
				await tick()
				const before = tables[name].length
				tables[name] = tables[name].filter((doc) => !matches(doc, where))
				return { deleted: before - tables[name].length }
			}
		}
		return chain
	}
	return {
		tables,
		accessed,
		collection: (name) => {
			accessed.add(name)
			if (!(name in tables)) throw new Error(`不应访问 collection(${name})`)
			return {
				where: (where) => query(name, where),
				doc: (id) => query(name, { _id: id }),
				add: async (doc) => {
					await tick()
					if (name === 'user-daily-play-counts' && tables[name].some((row) => row.day === doc.day && row.user_id === doc.user_id)) {
						throw new Error('E11000 duplicate key error collection: user-daily-play-counts index: day_user_id')
					}
					const row = { _id: `id-${nextId++}`, ...doc }
					tables[name].push(row)
					return { id: row._id }
				}
			}
		},
		command: { gt: (v) => ({ $gt: v }), gte: (v) => ({ $gte: v }), lt: (v) => ({ $lt: v }), inc: (v) => ({ $inc: v }) }
	}
}

/** 当前测试使用的假库；为 null 时任何集合或查询指令的访问都抛错。 */
let fakeDatabase = null
// 云函数模块加载时就会保存集合对象与 db.command，真正用到其属性时才转给 fakeDatabase
const deferred = (label, resolve) => new Proxy({}, {
	get(_, property) {
		if (!fakeDatabase) throw new Error(`不应访问 ${label}.${String(property)}`)
		return resolve()[property]
	}
})
const forbidden = (label) => new Proxy({}, {
	get(_, property) {
		throw new Error(`不应访问 ${label}.${String(property)}`)
	}
})
global.uniCloud = new Proxy({
	database: () => ({
		collection: (name) => deferred(`collection(${name})`, () => fakeDatabase.collection(name)),
		command: deferred('command', () => fakeDatabase.command)
	})
}, { get: (target, property) => target[property] || (() => ({})) })

// 相册封面定时更新换成记录调用的桩；其余本地不存在的第三方或 uniCloud 公共模块以空对象代替，相对路径的业务模块找不到时照常报错
const albumCoverCalls = []
const originalLoad = Module._load
Module._load = function (request) {
	if (request === 'auto-update-album-cover') return async () => { albumCoverCalls.push(Date.now()); return { ok: true } }
	try {
		return originalLoad.apply(this, arguments)
	} catch (error) {
		if (error.code === 'MODULE_NOT_FOUND' && !request.startsWith('.')) return {}
		throw error
	}
}
const photoIndex = require(path.join(PHOTO, 'index.obj.js'))
const playV3 = require(path.join(PHOTO, 'module/streaming/get-play-url-m3u8-v3.js'))
const { PaidTimelineError, computePaidEnd } = require(path.join(PHOTO, 'common/paid-timeline.js'))
const { DAILY_PLAY_LIMIT } = require(path.join(PHOTO, 'common/paid-play.js'))
Module._load = originalLoad

/** 把 Date.now 固定为 ms 后运行 fn（被测代码与假数据都按这个时刻算）。 */
async function at(ms, fn) {
	const realNow = Date.now
	Date.now = () => ms
	try {
		return await fn()
	} finally {
		Date.now = realNow
	}
}

/** 运行 fn 期间收集 console.error，并屏蔽 console.log 的输出。 */
async function captureErrors(fn) {
	const errors = []
	const { error: realError, log: realLog } = console
	console.error = (...args) => errors.push(args.map(String).join(' '))
	console.log = () => {}
	try {
		await fn()
	} finally {
		console.error = realError
		console.log = realLog
	}
	return errors
}

/** 一笔已支付会员订单（order_type=1、status=1），create_time 为毫秒。 */
function order(no, fee, createTime, extra = {}) {
	return { _id: `o${no}`, user_id: 'u1', order_type: 1, status: 1, out_trade_no: `VIPCZ${no}`, total_fee: fee, create_time: createTime, ...extra }
}

/** 默认是付费期内的会员：300 元订单 10 天前下单（付费期到 NOW+232 天），会员到期 NOW+30 天。 */
function setup({ user = {}, orders = [order(1, 300, NOW - 10 * DAY)], counts = [], m3u8 } = {}) {
	fakeDatabase = createDatabase({
		'user-accounts': [{ _id: 'u1', status: 0, vip: true, vip_expire_date: NOW + 30 * DAY, surplus_movie_count: 3, login_ip: '1.2.3.4', ...user }],
		'user-payment-orders': orders,
		'user-daily-play-counts': counts,
		'yike-album-files-m3u8file': m3u8 || [{ _id: 'm1', fsid: 111, expire_time: NOW + 10 * DAY, transcoding_status: 'available', m3u8_file_url: PLAY_URL, read_count: 0 }]
	})
	return fakeDatabase
}

/** 以 URL 化调用的方式请求播放地址。 */
function play(route = playV3, userId = 'u1') {
	const body = JSON.stringify({ user_id: userId, album_id: 'a1', fsid: '111', tid: '0' })
	return route.call({ getClientInfo: () => ({ clientIP: '1.2.3.4' }), getHttpInfo: () => ({ body, isBase64Encoded: false }) })
}

const success = { request_ip: '1.2.3.4', last_login_ip: '1.2.3.4', code: 200, message: '请求成功：准备播放', data: { playUrl: PLAY_URL } }
const fail = (message) => ({ code: 1005, message, data: null })
const countsOf = (database) => database.tables['user-daily-play-counts'].map(({ user_id, day, play_count, blocked_count }) => ({ user_id, day, play_count, blocked_count }))

const tests = []
const test = (name, fn) => tests.push({ name, fn })

// ---------------------------------------------------------------- 付费截止

test('付费截止：没有订单为 0', () => {
	assert.strictEqual(computePaidEnd(NOW + 100 * DAY, []), 0)
})

test('付费截止：2025-09-01（北京时间）起下单的才加充值赠送，截止补到当天 23:59:59', () => {
	const V = bj('2030-01-01T00:00:00')
	assert.strictEqual(computePaidEnd(V, [order(1, 135, bj('2025-08-31T23:59:59'))]), bj('2025-09-30T23:59:59'), '前一秒下单：只有 30 天')
	assert.strictEqual(computePaidEnd(V, [order(1, 135, bj('2025-09-01T00:00:00'))]), bj('2025-11-01T23:59:59'), '当天零点下单：30 + 31 天')
})

test('付费截止：多笔订单按下单时间首尾相接续期，中间断开的从下单时间重新算', () => {
	const V = bj('2030-01-01T00:00:00')
	const overlapping = [order(2, 135, bj('2025-07-01T12:00:00')), order(1, 200, bj('2025-06-01T12:00:00'))]
	assert.strictEqual(computePaidEnd(V, overlapping), bj('2025-09-29T23:59:59'), '90 天到 08-30 12:00，再接 30 天')
	const withGap = [order(1, 135, bj('2024-01-01T00:00:00')), order(2, 135, bj('2024-06-01T08:00:00'))]
	assert.strictEqual(computePaidEnd(V, withGap), bj('2024-07-01T23:59:59'))
})

test('付费截止：day_count 写错（500 元写成 500 天）按价格换算；两笔 500 元的 GXARCF 到 2029-03-29', () => {
	const V = bj('2055-12-31T23:59:59')
	const first = order(1, 500, bj('2026-07-25T10:12:14'), { day_count: 500 })
	assert.strictEqual(computePaidEnd(V, [first]), bj('2027-11-26T23:59:59'), '365 + 124 天')
	const second = order(2, 500, bj('2026-07-25T10:12:25'), { day_count: 500 })
	assert.strictEqual(computePaidEnd(V, [second, first]), bj('2029-03-29T23:59:59'))
})

test('付费截止：不超过现在的 vip_expire_date；会员到期为空按 0', () => {
	const orders = [order(1, 500, bj('2026-07-25T10:12:14'))]
	assert.strictEqual(computePaidEnd(bj('2026-12-01T15:30:00'), orders), bj('2026-12-01T15:30:00'))
	assert.strictEqual(computePaidEnd(null, orders), 0)
})

test('付费截止：下单时间是秒也能算，结果与毫秒相同', () => {
	const V = bj('2030-01-01T00:00:00')
	const ms = bj('2026-03-07T08:00:00')
	assert.strictEqual(computePaidEnd(V, [order(1, 300, ms / 1000)]), computePaidEnd(V, [order(1, 300, ms)]))
})

test('付费截止：订单不符合新版迁移规则时整体失败（未配置的套餐价、金额非整数、订单号重复或为空、未支付、时间错误）', () => {
	const V = bj('2030-01-01T00:00:00')
	const t = bj('2025-01-01T00:00:00')
	const cases = {
		'未配置的套餐价': [order(1, 99, t)],
		'金额非整数': [order(1, 135.5, t)],
		'订单号重复': [order(1, 135, t), order(1, 135, t + DAY)],
		'订单号为空': [order(1, 135, t, { out_trade_no: ' ' })],
		'未支付': [order(1, 135, t, { status: 0 })],
		'下单时间错误': [order(1, 135, 'abc')],
		'混有一笔正常订单': [order(1, 135, t), order(2, 15, t + DAY)]
	}
	for (const [name, orders] of Object.entries(cases)) {
		assert.throws(() => computePaidEnd(V, orders), PaidTimelineError, name)
	}
})

// ---------------------------------------------------------------- play-url-m3u8 的放行判断

test('播放：会员但没有任何付费订单（邀请、注册送、人工调、永久会员）→ 提示更新新版，不计数、不扣免费次数', async () => {
	const database = setup({ user: { vip_expire_date: bj('2055-12-31T23:59:59') }, orders: [] })
	assert.deepStrictEqual(await at(NOW, () => play()), fail(DENIED))
	assert.deepStrictEqual(countsOf(database), [])
	assert.strictEqual(database.tables['user-accounts'][0].surplus_movie_count, 3)
	assert.strictEqual(database.tables['yike-album-files-m3u8file'][0].read_count, 0, '没有去取播放地址')
})

test('播放：在付费期内 → 返回播放地址，响应格式不变，当天计 1 次', async () => {
	const database = setup()
	assert.deepStrictEqual(await at(NOW, () => play()), success)
	assert.deepStrictEqual(countsOf(database), [{ user_id: 'u1', day: '2026-12-02', play_count: 1, blocked_count: 0 }])
	assert.strictEqual(database.tables['user-accounts'][0].surplus_movie_count, 3, '会员播放不动免费次数')
})

test('播放：付费期已过但仍是会员（之后靠邀请、人工或永久拉长）→ 挡住', async () => {
	for (const V of [NOW + 300 * DAY, bj('2055-12-31T23:59:59')]) {
		const database = setup({ user: { vip_expire_date: V }, orders: [order(1, 135, bj('2025-01-01T00:00:00'))] })
		assert.deepStrictEqual(await at(NOW, () => play()), fail(DENIED))
		assert.deepStrictEqual(countsOf(database), [])
	}
})

test('播放：付费截止正好到现在为止（不含现在）→ 挡住；早 1 毫秒 → 放行', async () => {
	// 2025-09-01 之前下单，没有充值赠送：30 天后的 23:59:59 截止
	const end = bj('2025-07-31T23:59:59')
	const orders = [order(1, 135, bj('2025-07-01T23:59:59'))]
	setup({ user: { vip_expire_date: end + DAY }, orders })
	assert.deepStrictEqual(await at(end, () => play()), fail(DENIED))
	setup({ user: { vip_expire_date: end + DAY }, orders })
	assert.deepStrictEqual(await at(end - 1, () => play()), success)
})

test('播放：vip=false 时即使有付费期也挡住（保留原有会员条件），不查订单', async () => {
	const database = setup({ user: { vip: false } })
	assert.deepStrictEqual(await at(NOW, () => play()), fail(DENIED))
	assert.ok(!database.accessed.has('user-payment-orders'))
})

test('播放：非会员还有免费观看次数 → 挡住，不扣次数、不改 vip，不查订单', async () => {
	const database = setup({ user: { vip: false, vip_expire_date: 0, surplus_movie_count: 5 } })
	assert.deepStrictEqual(await at(NOW, () => play()), fail(DENIED))
	const user = database.tables['user-accounts'][0]
	assert.deepStrictEqual([user.surplus_movie_count, user.vip], [5, false])
	assert.ok(!database.accessed.has('user-payment-orders'))
	assert.deepStrictEqual(countsOf(database), [])
})

test('播放：封禁账号、用户不存在的提示与顺序不变，不查订单、不计数', async () => {
	let database = setup({ user: { status: 3 } })
	assert.deepStrictEqual(await at(NOW, () => play()), fail('已被永久封禁'))
	assert.ok(!database.accessed.has('user-payment-orders') && !database.accessed.has('user-daily-play-counts'))
	database = setup()
	assert.deepStrictEqual(await at(NOW, () => play(playV3, 'u-missing')), fail('用户不存在'))
	assert.ok(!database.accessed.has('user-payment-orders') && !database.accessed.has('user-daily-play-counts'))
})

test('播放：付费订单不符合新版迁移规则 → 按没有真实付款挡住，并记错误日志', async () => {
	const database = setup({ orders: [order(1, 300, NOW - 10 * DAY), order(2, 99, NOW - 20 * DAY)] })
	let res
	const errors = await captureErrors(async () => { res = await at(NOW, () => play()) })
	assert.deepStrictEqual(res, fail(DENIED))
	assert.strictEqual(errors.length, 1)
	assert.ok(errors[0].includes('u1') && errors[0].includes('99 元套餐未配置对应天数'), errors[0])
	assert.deepStrictEqual(countsOf(database), [])
})

// ---------------------------------------------------------------- 每日上限

test('每日上限：第 150 次能播，第 151 次被挡并记被挡次数', async () => {
	assert.strictEqual(DAILY_PLAY_LIMIT, 150)
	const database = setup()
	for (let i = 1; i <= 150; i++) {
		assert.deepStrictEqual(await at(NOW + i, () => play()), success, `第 ${i} 次`)
	}
	assert.deepStrictEqual(await at(NOW + 151, () => play()), fail(LIMITED))
	assert.deepStrictEqual(countsOf(database), [{ user_id: 'u1', day: '2026-12-02', play_count: 150, blocked_count: 1 }])
})

test('每日上限：跨过北京时间零点重新计数，前一天的记录保留', async () => {
	const database = setup({ counts: [{ user_id: 'u1', day: '2026-12-02', play_count: 150, blocked_count: 0 }] })
	assert.deepStrictEqual(await at(bj('2026-12-02T23:59:59.999'), () => play()), fail(LIMITED))
	assert.deepStrictEqual(await at(bj('2026-12-03T00:00:00'), () => play()), success)
	assert.deepStrictEqual(countsOf(database), [
		{ user_id: 'u1', day: '2026-12-02', play_count: 150, blocked_count: 1 },
		{ user_id: 'u1', day: '2026-12-03', play_count: 1, blocked_count: 0 }
	])
})

test('每日上限：并发请求不超过上限，当天第一次的并发新建只留一条记录', async () => {
	const database = setup()
	const results = await at(NOW, () => Promise.all(Array.from({ length: 160 }, () => play())))
	assert.strictEqual(results.filter((res) => res.code === 200).length, 150)
	assert.ok(results.filter((res) => res.code !== 200).every((res) => res.message === LIMITED))
	assert.deepStrictEqual(countsOf(database), [{ user_id: 'u1', day: '2026-12-02', play_count: 150, blocked_count: 10 }])
})

test('每日上限：已有记录时的并发（140 次后同时来 30 个）也正好停在 150', async () => {
	const database = setup({ counts: [{ user_id: 'u1', day: '2026-12-02', play_count: 140, blocked_count: 0 }] })
	const results = await at(NOW, () => Promise.all(Array.from({ length: 30 }, () => play())))
	assert.strictEqual(results.filter((res) => res.code === 200).length, 10)
	assert.deepStrictEqual(countsOf(database), [{ user_id: 'u1', day: '2026-12-02', play_count: 150, blocked_count: 20 }])
})

test('每日上限：取地址失败不计数（视频未分配服务器、转码中），之后成功的照常计 1 次', async () => {
	const pending = { _id: 'm1', fsid: 111, expire_time: NOW + DAY, transcoding_status: 'transcoding', m3u8_file_url: '' }
	for (const m3u8 of [[], [pending]]) {
		const database = setup({ m3u8 })
		const res = await at(NOW, () => play())
		assert.strictEqual(res.code, 1005)
		assert.ok(/暂未分配服务器|转码中/.test(res.message), res.message)
		assert.deepStrictEqual(countsOf(database), [{ user_id: 'u1', day: '2026-12-02', play_count: 0, blocked_count: 0 }])
	}
	const database = setup({ counts: [{ user_id: 'u1', day: '2026-12-02', play_count: 149, blocked_count: 0 }], m3u8: [] })
	await at(NOW, () => play())
	assert.deepStrictEqual(countsOf(database)[0].play_count, 149, '失败后退回，第 150 次仍可用')
	database.tables['yike-album-files-m3u8file'].push({ _id: 'm1', fsid: 111, expire_time: NOW + DAY, transcoding_status: 'available', m3u8_file_url: PLAY_URL })
	assert.deepStrictEqual(await at(NOW, () => play()), success)
	assert.deepStrictEqual(countsOf(database)[0].play_count, 150)
})

test('每日上限：取地址失败后退回计数也失败时，只记错误日志，仍返回取地址失败的提示', async () => {
	const database = setup({ m3u8: [] })
	const collection = database.collection
	database.collection = (name) => {
		const target = collection(name)
		if (name !== 'user-daily-play-counts') return target
		return {
			...target,
			where: (where) => {
				const chain = target.where(where)
				return { ...chain, update: async (data) => {
					if (data.play_count && data.play_count.$inc === -1) throw new Error('模拟退回失败')
					return chain.update(data)
				} }
			}
		}
	}
	let res
	const errors = await captureErrors(async () => { res = await at(NOW, () => play()) })
	assert.strictEqual(res.code, 1005)
	assert.ok(res.message.includes('暂未分配服务器'), res.message)
	assert.strictEqual(errors.length, 1)
	assert.ok(errors[0].includes('退回账号 u1 2026-12-02 的播放计数失败'), errors[0])
	assert.strictEqual(countsOf(database)[0].play_count, 1, '退回失败时偏严多算 1 次')
})

test('定时触发 _timing：删除 30 天前的计数，失败只记日志、不影响相册封面更新', async () => {
	const days = ['2026-11-01', '2026-11-02', '2026-11-03', '2026-12-02']
	const database = setup({ counts: days.map((day) => ({ user_id: 'u1', day, play_count: 1, blocked_count: 0 })) })
	albumCoverCalls.length = 0
	const errors = await captureErrors(() => at(NOW, () => photoIndex._timing({ Time: new Date(NOW).toISOString() })))
	assert.deepStrictEqual(errors, [])
	assert.deepStrictEqual(countsOf(database).map((row) => row.day), days.slice(1))
	assert.strictEqual(albumCoverCalls.length, 1)

	fakeDatabase = createDatabase({})
	const failed = await captureErrors(() => at(NOW, () => photoIndex._timing({ Time: new Date(NOW).toISOString() })))
	assert.strictEqual(failed.length, 1)
	assert.ok(failed[0].includes('删除过期的每日播放计数失败'), failed[0])
	assert.strictEqual(albumCoverCalls.length, 2)
})

// ---------------------------------------------------------------- 路由归类

test('app-photo-baidu 全部路由：发出播放地址的都经过真实付款核对或已停用；新增路由必须在这里归类', async () => {
	const routes = {
		// 发出播放地址：同一个 v3 实现，经过 acquirePaidPlay
		gated: ['play-url-m3u8', 'getPlayUrlM3U8_V3'],
		// 已停用：固定返回失败，不读请求、不查库
		disabled: ['play-url-mp4', 'getPlayUrlM3U8New', 'getPlayUrlM3U8NewTest'],
		// 列表与详情：不返回播放地址（列表里的 dlink 已置空或未查询）
		listing: ['files', 'file-detail', 'file-search', 'albums', 'album-files', 'album-detail', 'persons', 'gay-comics'],
		// get-streaming.js 写死了一个测试视频，不看请求里的视频和账号，不属于按会员放行的接口
		fixedTestVideo: ['streaming'],
		hooks: ['_before', '_timing']
	}
	const exported = Object.keys(photoIndex).filter((key) => typeof photoIndex[key] === 'function').sort()
	assert.deepStrictEqual(exported, Object.values(routes).flat().sort())

	for (const route of routes.gated) {
		assert.strictEqual(photoIndex[route], playV3, route)
		setup({ orders: [] })
		assert.deepStrictEqual(await at(NOW, () => play(photoIndex[route])), fail(DENIED), route)
		setup()
		assert.deepStrictEqual(await at(NOW, () => play(photoIndex[route])), success, route)
	}
	fakeDatabase = null
	for (const route of routes.disabled) {
		assert.deepStrictEqual(await photoIndex[route].call(forbidden('this')), fail(DISABLED), route)
	}
})

;(async () => {
	let failed = 0
	for (const { name, fn } of tests) {
		try {
			await fn()
			console.log(`ok   ${name}`)
		} catch (error) {
			failed++
			console.log(`FAIL ${name}\n     ${error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n     ') : error}`)
		} finally {
			fakeDatabase = null
		}
	}
	console.log(`\n${tests.length - failed}/${tests.length} 通过`)
	process.exit(failed ? 1 : 0)
})()
