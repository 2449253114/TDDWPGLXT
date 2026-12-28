/**
 * LEGACY-1 新版上线后旧版停发会员与换首页公告的行为测试，本地 Node 直接运行，不连接数据库：
 *   node scripts/tests/legacy-1-shutdown.test.js
 *
 * 覆盖：
 * - app-user-auth：bind-invitation 固定返回停用提示，不读请求、不查库；定时任务 _timing 不再刷新免费观看次数；其余路由不变。
 * - app-bluetu-pay：orders-vip、orders-vip-v3 返回停止开通会员的提示，code 保持 1（旧版 App 只在 code 为 1 时 toast），不查库；
 *   付款补发与金币相关路由不变。
 * - app-photo-baidu 首页文件列表：首次加载（last_id 为 "0"）时最前面依次是新版免费剧、停用通知、安装教程三张海报，
 *   推荐页宽高与海报原图一致，三种取数方式都插入；到北京时间 2027-12-31 23:59:59 停止显示。
 * - 播放（play-url-m3u8）原有的非会员免费次数用例已由 LEGACYPLAY-1 取代：非会员不再放行，见 legacyplay-1-paid-play.test.js。
 *
 * 数据库集合与请求信息一旦被访问就抛错，用来证明停用后的接口既不读请求、也不查库；首页文件列表用内存假库。
 */
'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')
const Module = require('module')

const PROJECT_ROOT = path.resolve(__dirname, '..', '..')
const FUNCTIONS = path.join(PROJECT_ROOT, 'uniCloud-aliyun/cloudfunctions')

const UPLOADS = 'https://mp-9909fa0f-9b68-46fb-afbb-997488dc33b3.cdn.bspapp.com/shoudong-uploads/'
/** 首页最前面的海报，按显示顺序。 */
const NOTICES = [
	{ _id: '00000333332222233333', url: UPLOADS + 'legacy_new_version_1300.webp', size: ['1080', '1790'], title: '新版有 8 部剧整部免费看，点开看' },
	{ _id: '00000111112222233333', url: UPLOADS + 'legacy_eol_notice.webp', size: ['1080', '1790'], title: '旧版停用通知，点开看怎么换新版' },
	{ _id: '00000555552222233333', url: UPLOADS + 'legacy_install_help.webp', size: ['1080', '1799'], title: '装不上新版？点开看怎么装' }
]
const NOTICE_IDS = NOTICES.map((notice) => notice._id)
/** 公告到期或翻页时，每种取数方式应返回的完整 _id 列表（假库只有一个文件）；键必须与云函数 switch 的 case 一一对应。 */
const LIST_WITHOUT_NOTICE = {
	randomSample: ['file-1'],
	createTime: ['file-1'],
	createTimeGroupStick: ['stickyHeader_file-1', 'file-1']
}
const NOTICE_END = Date.parse('2027-12-31T23:59:59+08:00')

const accessed = []
const forbidden = (label) => new Proxy({}, {
	get(_, property) {
		accessed.push(`${label}.${String(property)}`)
		throw new Error(`不应访问 ${label}.${String(property)}`)
	}
})

/** 当前测试使用的数据库；为 null 时任何集合或查询指令的访问都抛错。 */
let fakeDatabase = null
/** 云函数模块加载时就会保存集合对象与 db.command，真正用到其属性时才转给 fakeDatabase 或判定越界。 */
const deferred = (label, resolve) => new Proxy({}, {
	get(_, property) {
		if (fakeDatabase) return resolve()[property]
		accessed.push(`${label}.${String(property)}`)
		throw new Error(`不应访问 ${label}.${String(property)}`)
	}
})
global.uniCloud = new Proxy({
	database: () => ({
		collection: (name) => deferred(`collection(${name})`, () => fakeDatabase.collection(name)),
		command: deferred('command', () => fakeDatabase.command)
	})
}, { get: (target, property) => target[property] || (() => ({})) })

// 本地不存在的第三方或 uniCloud 公共模块以空对象代替；相对路径的业务模块找不到时照常报错
const originalLoad = Module._load
Module._load = function (request) {
	try {
		return originalLoad.apply(this, arguments)
	} catch (error) {
		if (error.code === 'MODULE_NOT_FOUND' && !request.startsWith('.')) return {}
		throw error
	}
}
const userAuth = require(path.join(FUNCTIONS, 'app-user-auth/index.obj.js'))
const userAuthLogin = require(path.join(FUNCTIONS, 'app-user-auth/module/login/index.js'))
const userAuthUser = require(path.join(FUNCTIONS, 'app-user-auth/module/user/index.js'))
const pay = require(path.join(FUNCTIONS, 'app-bluetu-pay/index.obj.js'))
const payOrders = require(path.join(FUNCTIONS, 'app-bluetu-pay/module/pay-orders/index.js'))
const CATEGORY_FILES = path.join(FUNCTIONS, 'app-photo-baidu/module/file/category-files.js')
const categoryFiles = require(CATEGORY_FILES)
Module._load = originalLoad

/**
 * 首页文件列表用到的假库，查询条件一律忽略：随机推荐走 m3u8 记录 → 文件 → 视频拼图；
 * 按时间取数直接查文件，并读 system-app-config 的封面类型。每个集合各一条记录。
 */
function createPhotoDatabase() {
	const file = {
		_id: 'file-1', fsid: 111, album_id: 'album-1', category: 1, file_type: 'video', ctime: 1700000000,
		thumburl: ['https://example.com/a.jpg', 'https://example.com/b.jpg'],
		extra_info: { width: '1920', height: '1080' }, duration_format: '01:00'
	}
	const chain = (data) => {
		const query = { end: async () => ({ data }), get: async () => ({ data }) }
		for (const name of ['match', 'sample', 'sort', 'limit', 'where', 'field', 'orderBy']) query[name] = () => query
		return query
	}
	const rows = {
		'yike-album-files-m3u8file': [{ fsid: 111 }],
		'yike-album-files': [file],
		'yike-video-puzzle': [],
		'system-app-config': [{ app_file_cover_type: 0 }]
	}
	return {
		collection: (name) => {
			if (!(name in rows)) throw new Error(`不应访问 collection(${name})`)
			return { aggregate: () => chain(rows[name]), where: () => chain(rows[name]), get: async () => ({ data: rows[name] }) }
		},
		command: { gt: (value) => ({ $gt: value }), in: (value) => ({ $in: value }) }
	}
}

/** 以 URL 化调用的方式请求首页文件列表，now 为调用时的 Date.now()。 */
async function homeFiles({ fetchMethod = 'randomSample', last_id = '0', now = Date.now() } = {}) {
	const realNow = Date.now
	Date.now = () => now
	try {
		const body = JSON.stringify({ pageSize: 10, category: 0, last_create_time: 0, last_id, fetchMethod })
		return await categoryFiles.call({ getHttpInfo: () => ({ body, isBase64Encoded: false }) })
	} finally {
		Date.now = realNow
	}
}

const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('bind-invitation：固定返回停用提示，不读请求、不查库、不发会员', async () => {
	accessed.length = 0
	const res = await userAuth['bind-invitation'].call(forbidden('this'))
	assert.deepStrictEqual(res, { code: 1005, message: '旧版已停止邀请奖励，请更新到新版熊多多', data: null })
	assert.deepStrictEqual(accessed, [], '停用后的接口不应读取请求或访问数据库')
	assert.notStrictEqual(userAuth['bind-invitation'], userAuthUser.bindInvitation, '路由不应再指向原绑定实现')
})

test('_timing：定时触发不再刷新免费观看次数，不访问数据库', async () => {
	accessed.length = 0
	const res = await userAuth._timing({ Time: new Date().toISOString() })
	assert.deepStrictEqual(res, { skipped: true })
	assert.deepStrictEqual(accessed, [], '定时任务不应再修改用户数据')
})

test('app-user-auth 其余路由不变：登录仍走 v2，邀请记录与资料接口照常', () => {
	assert.strictEqual(userAuth['oaid-login'], userAuthLogin.verifyOaidLoginV2)
	assert.strictEqual(userAuth['oaid-login-v2'], userAuthLogin.verifyOaidLoginV2)
	assert.strictEqual(userAuth.info, userAuthUser.getUserInfo)
	assert.strictEqual(userAuth['invitation-records'], userAuthUser.invitationRecords)
	assert.strictEqual(userAuth['my-inviter-info'], userAuthUser.myInviterInfo)
})

test('orders-vip / orders-vip-v3：返回停止开通会员的提示，code 保持 1，不查库', async () => {
	for (const route of ['orders-vip', 'orders-vip-v3']) {
		accessed.length = 0
		const context = {
			getClientInfo: () => ({ clientIP: '1.2.3.4' }),
			getHttpInfo: () => ({ body: JSON.stringify({ user_id: 'u1', goods_id: 'g1' }), isBase64Encoded: false })
		}
		const res = await pay[route].call(context)
		assert.deepStrictEqual(res, {
			code: 1,
			message: '旧版已停止开通会员，请更新到新版熊多多',
			data: { out_trade_no: '00001111', pay_url: '', request_id: '000000000' }
		}, route)
		assert.deepStrictEqual(accessed, [], `${route} 不应访问数据库`)
	}
})

test('app-bluetu-pay 其余路由不变：已付订单补发与金币下单照常', () => {
	assert.strictEqual(pay['orders-vip'], payOrders.createVipOrderV2)
	assert.strictEqual(pay['orders-vip-v3'], payOrders.createVipOrderV3)
	assert.strictEqual(pay['pay-order'], payOrders.getPayOrder)
	assert.strictEqual(pay['async-ltzf-order-status'], payOrders.asyncBlueTuOrderStatus)
	assert.strictEqual(pay['orders-coins'], payOrders.createCoinOrder)
})

/** 核对列表最前面的海报：图片地址、类别、宽高与标题（宽高、标题只有随机推荐才改）。 */
function assertNotices(list, fetchMethod) {
	NOTICES.forEach((expected, index) => {
		const notice = list[index]
		const label = `${fetchMethod} 第 ${index + 1} 张`
		assert.strictEqual(notice._id, expected._id, label)
		assert.strictEqual(notice.thumburl, expected.url, label)
		assert.strictEqual(notice.thumburl_persistent, expected.url, label)
		assert.strictEqual(notice.category, 3, `${label}：公告应按图片显示，不出现播放按钮`)
		assert.strictEqual(notice.file_type, 'image', label)
		assert.strictEqual(notice.album_id, '0', label)
		if (fetchMethod === 'randomSample') {
			assert.deepStrictEqual([notice.extra_info.width, notice.extra_info.height], expected.size, label)
			assert.strictEqual(notice.album_info.person_info.name, expected.title, label)
			assert.strictEqual(notice.album_info.title, expected.title, label)
		} else {
			assert.strictEqual(notice.album_info, undefined, `${label}：按时间取数的结果没有 album_info，不应补出来`)
		}
	})
}

test('首页公告：推荐页首次加载最前面依次是新版免费剧、停用通知和安装教程，宽高与海报原图一致', async () => {
	fakeDatabase = createPhotoDatabase()
	try {
		const res = await homeFiles({ now: NOTICE_END - 1 })
		assert.strictEqual(res.code, 200, JSON.stringify(res))
		assert.deepStrictEqual(res.data.list.map((item) => item._id), [...NOTICE_IDS, 'file-1'])
		assert.strictEqual(res.data.total, NOTICES.length + 1)
		assertNotices(res.data.list, 'randomSample')
		const first = res.data.list[NOTICES.length]
		assert.deepStrictEqual([first.extra_info.width, first.extra_info.height], ['1920', '1080'], '复制公告不应改动原文件数据')
		assert.strictEqual(first.album_info.person_info.name, '', '原文件标题保持为空')
	} finally {
		fakeDatabase = null
	}
})

test('首页公告：视频/图片页（createTimeGroupStick）与 createTime 首次加载同样插入，原有日期分组不变', async () => {
	fakeDatabase = createPhotoDatabase()
	try {
		const grouped = await homeFiles({ fetchMethod: 'createTimeGroupStick', now: NOTICE_END - 1 })
		assert.strictEqual(grouped.code, 200, JSON.stringify(grouped))
		assert.deepStrictEqual(grouped.data.list.map((item) => item._id), [...NOTICE_IDS, 'stickyHeader_file-1', 'file-1'])
		assertNotices(grouped.data.list, 'createTimeGroupStick')
		const header = grouped.data.list[NOTICES.length]
		assert.deepStrictEqual([header.file_type, header.category], ['stickyHeader', 999], '公告从日期分组项复制，不应改动分组项本身')

		const byTime = await homeFiles({ fetchMethod: 'createTime', now: NOTICE_END - 1 })
		assert.strictEqual(byTime.code, 200, JSON.stringify(byTime))
		assert.deepStrictEqual(byTime.data.list.map((item) => item._id), [...NOTICE_IDS, 'file-1'])
		assertNotices(byTime.data.list, 'createTime')
		assert.strictEqual(byTime.data.list[NOTICES.length].category, 1, '原文件类别不变')
	} finally {
		fakeDatabase = null
	}
})

test('首页公告：三种取数方式到北京时间 2027-12-31 23:59:59 起都不再显示；翻页（last_id 非 "0"）也不显示', async () => {
	fakeDatabase = createPhotoDatabase()
	try {
		const switchCases = [...fs.readFileSync(CATEGORY_FILES, 'utf8').matchAll(/case "(\w+)":/g)].map((match) => match[1])
		assert.deepStrictEqual(Object.keys(LIST_WITHOUT_NOTICE).sort(), switchCases.sort(), '云函数的取数方式有增减，公告用例要跟着补')
		const cases = [
			{ now: NOTICE_END, last_id: '0' },
			{ now: NOTICE_END + 1, last_id: '0' },
			{ now: NOTICE_END - 1, last_id: 'file-0' }
		]
		for (const [fetchMethod, expected] of Object.entries(LIST_WITHOUT_NOTICE)) {
			for (const { now, last_id } of cases) {
				const res = await homeFiles({ fetchMethod, last_id, now })
				assert.strictEqual(res.code, 200, JSON.stringify(res))
				assert.deepStrictEqual(res.data.list.map((item) => item._id), expected, `${fetchMethod} now=${now} last_id=${last_id}`)
			}
		}
	} finally {
		fakeDatabase = null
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
		}
	}
	console.log(`\n${tests.length - failed}/${tests.length} 通过`)
	process.exit(failed ? 1 : 0)
})()
