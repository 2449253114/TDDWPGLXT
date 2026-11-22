/**
 * 设备号片段出口测试（LEGACY-1），本地 Node 直接运行，不连接数据库：
 *   node scripts/tests/device-oaid-exposure.test.js
 *
 * 新版“旧版付费账号迁移”（legacy-migration/migrate → 旧库 legacy-migration-api/user-info）用“邀请码 + 设备号前 3 位、后 4 位”
 * 核对身份。本测试覆盖 app-user-auth 中所有会返回 device_oaid 的接口，验证：
 * - 只凭邀请码或别人的 _id 能调用的出口（invitation-records、my-inviter-info、按邀请码的 info、update）不再返回片段，统一为 ****；
 * - 按 _id 的 info 仍返回本人片段（旧版 App 侧边栏显示、新版迁移指引依赖），一键登录不在本文件（见 oaid-register.test.js）；
 * - 返回结构不变：字段名与类型不变，旧版 App（UBear）解析与显示不会出错。旧版侧边栏头像对非 null 的 device_oaid 直接
 *   substring(0, 3)、substring(length - 4, length)（Java 越界即抛异常闪退），这里按 Java 规则模拟；
 * - invitation-records 的 userId 必须是非空字符串（原先传空串会返回所有没有邀请人的账号）。
 */
'use strict'

const assert = require('assert')
const path = require('path')

const MODULE_DIR = path.resolve(__dirname, '..', '..', 'uniCloud-aliyun/cloudfunctions/app-user-auth/module/user')
const USERS = 'user-accounts'
const OAID = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const FRAGMENT = /^.{3}\*{4}.{4}$/

/** 内存假库：支持本文件涉及接口用到的 where / doc / field / orderBy / limit / get / updateAndReturn，并记录访问。 */
function createFakeDb() {
	const state = { users: [], log: [] }
	class Query {
		constructor(name, filter = {}, fields = null) {
			this.name = name
			this.filter = filter
			this.fields = fields
		}
		rows() {
			assert.strictEqual(this.name, USERS, `不应访问 ${this.name}`)
			return state.users.filter((doc) => Object.entries(this.filter).every(([key, value]) => doc[key] === value))
		}
		project(doc) {
			if (!this.fields) return { ...doc }
			const result = { _id: doc._id }
			for (const key of Object.keys(this.fields)) if (key in doc) result[key] = doc[key]
			return result
		}
		where(filter) { return new Query(this.name, filter, this.fields) }
		doc(id) { return new Query(this.name, { _id: id }, this.fields) }
		field(fields) { return new Query(this.name, this.filter, fields) }
		orderBy() { return this }
		limit() { return this }
		async get() {
			state.log.push('get')
			return { data: this.rows().map((doc) => this.project(doc)) }
		}
		async updateAndReturn(data) {
			state.log.push('updateAndReturn')
			const doc = this.rows()[0]
			if (!doc) return { updated: 0, doc: null }
			Object.assign(doc, data)
			return { updated: 1, doc: { ...doc } }
		}
	}
	return {
		state,
		reset(users) { state.users = users.map((doc) => ({ ...doc })); state.log = [] },
		// 云函数模块加载时会取所有集合对象，真正查询时才校验只访问用户表
		database: () => ({ collection: (name) => new Query(name), command: {} })
	}
}

const fake = createFakeDb()
global.uniCloud = { database: () => fake.database() }
const getUserInfo = require(path.join(MODULE_DIR, 'get-user-info.js'))
const updateUserInfo = require(path.join(MODULE_DIR, 'update-user-info.js'))
const invitationRecords = require(path.join(MODULE_DIR, 'invitation/invitation-records.js'))
const myInviterInfo = require(path.join(MODULE_DIR, 'invitation/my-inviter-info.js'))

function call(fn, params) {
	return fn.call({ getHttpInfo: () => ({ body: JSON.stringify(params), isBase64Encoded: false }) })
}

function user(id, extra = {}) {
	return {
		_id: id, device_oaid: `${id}-${OAID}`, my_invite_code: `C-${id}`, inviter_uid: '', invite_time: 0,
		vip: false, vip_expire_date: 0, status: 0, nickname: '', avatar: '', ...extra
	}
}
/** 库里没有 device_oaid 字段的账号（字段缺失，而不是值为 undefined）。 */
function userWithoutOaid(id, extra = {}) {
	const { device_oaid, ...rest } = user(id, extra)
	return rest
}

/** 邀请人 a；b、c 是 a 邀请的人，c 库里没有设备号；d 是没有邀请人的账号（原先 userId 传空串时会被查出）。 */
const USERS_FIXTURE = [
	user('a'),
	user('b', { inviter_uid: 'a', invite_time: 2 }),
	userWithoutOaid('c', { inviter_uid: 'a', invite_time: 1 }),
	user('d')
]

/** 按 Java String.substring 的规则截取：越界抛错（旧版 App 会因此闪退）。 */
function javaSubstring(text, begin, end) {
	if (begin < 0 || end > text.length || begin > end) throw new Error(`StringIndexOutOfBoundsException: ${begin}, ${end}, length ${text.length}`)
	return text.substring(begin, end)
}

/** 模拟旧版 App 对 device_oaid 的全部用法，任一处出错即抛异常。 */
function renderLikeLegacyApp(oaid) {
	if (oaid !== undefined && oaid !== null && typeof oaid !== 'string') throw new Error(`device_oaid 类型应为字符串，实际 ${typeof oaid}`)
	// 侧边栏头像 UserAvatar：oaid?.let { substring(0, 3) + "****" + substring(len - 4, len) }
	if (oaid != null) javaSubstring(oaid, 0, 3) + '****' + javaSubstring(oaid, oaid.length - 4, oaid.length)
	// 侧边栏用户名行：长度 >= 7 时 take(3) + **** + takeLast(4)，否则原样显示
	const sidebar = oaid != null && oaid.length >= 7 ? `${oaid.slice(0, 3)}****${oaid.slice(-4)}` : oaid
	// 邀请页列表：oaid ?: "未知设备"
	const inviteRow = oaid == null ? '未知设备' : oaid
	return { sidebar, inviteRow }
}

const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('invitation-records：userId 为空、缺失或不是字符串时拒绝，不查库（原先传空串会查出所有没有邀请人的账号）', async () => {
	for (const params of [{ userId: '' }, {}, { userId: 123 }, { userId: { $ne: '' } }, { userId: null }]) {
		fake.reset(USERS_FIXTURE)
		const res = await call(invitationRecords, params)
		assert.deepStrictEqual(res, { code: 1005, message: '缺少用户ID', data: null }, JSON.stringify(params))
		assert.deepStrictEqual(fake.state.log, [], `${JSON.stringify(params)} 不应查库`)
	}
})

test('invitation-records：被邀请人的设备号完全隐藏，字段与结构不变，旧版邀请页照常显示', async () => {
	fake.reset(USERS_FIXTURE)
	const res = await call(invitationRecords, { userId: 'a' })
	assert.strictEqual(res.code, 200, JSON.stringify(res))
	assert.strictEqual(res.message, '查询邀请记录成功，你已邀请 2 人')
	assert.deepStrictEqual(Object.keys(res.data).sort(), ['list', 'total'])
	assert.strictEqual(res.data.total, 2)
	const [b, c] = res.data.list
	assert.deepStrictEqual(b, { my_invite_code: 'C-b', device_oaid: '****', invite_time: 2 })
	assert.deepStrictEqual(c, { my_invite_code: 'C-c', invite_time: 1 }, '库里没有设备号时仍不返回该字段（App 显示“未知设备”）')
	assert.deepStrictEqual(res.data.list.map((item) => renderLikeLegacyApp(item.device_oaid).inviteRow), ['****', '未知设备'])
})

test('my-inviter-info：邀请人设备号完全隐藏，且不带出邀请人 _id（有没有设备号都一样）', async () => {
	fake.reset(USERS_FIXTURE)
	const res = await call(myInviterInfo, { userId: 'b' })
	assert.strictEqual(res.code, 200, JSON.stringify(res))
	assert.deepStrictEqual(res.data, { inviterInfo: { device_oaid: '****' }, invite_time: 2 })

	fake.reset([userWithoutOaid('a'), user('b', { inviter_uid: 'a', invite_time: 2 })])
	const noOaid = await call(myInviterInfo, { userId: 'b' })
	assert.deepStrictEqual(noOaid.data, { inviterInfo: {}, invite_time: 2 }, '原先邀请人没有设备号时会带出 _id')
})

test('info：按 _id 返回本人片段（旧版侧边栏与新版迁移指引依赖），按邀请码只返回 ****；两种查询返回的字段名与类型一致', async () => {
	fake.reset(USERS_FIXTURE)
	const own = await call(getUserInfo, { _id: 'b' })
	const byCode = await call(getUserInfo, { my_invite_code: 'C-b' })
	assert.strictEqual(own.code, 200)
	assert.strictEqual(byCode.code, 200)
	assert.strictEqual(own.data.device_oaid, 'b-0****cdef')
	assert.strictEqual(byCode.data.device_oaid, '****')
	assert.deepStrictEqual(Object.keys(byCode.data).sort(), Object.keys(own.data).sort())
	for (const key of Object.keys(own.data)) assert.strictEqual(typeof byCode.data[key], typeof own.data[key], key)
	assert.strictEqual(byCode.data._id, 'b', '网页版客服用 _id 登录')
	assert.strictEqual(byCode.data.status, 0, '网页版客服用 status 拦截封禁账号')
	assert.strictEqual(byCode.data.my_invite_code, 'C-b', '网页版客服用邀请码做昵称')
})

test('update：返回值的设备号完全隐藏', async () => {
	fake.reset(USERS_FIXTURE)
	const res = await call(updateUserInfo, { _id: 'b', nickname: 'x' })
	assert.strictEqual(res.code, 200, JSON.stringify(res))
	assert.strictEqual(res.data.device_oaid, '****')
})

test('只凭邀请码或别人的 _id 能调用的出口都拿不到“前 3 + **** + 后 4”的片段', async () => {
	fake.reset(USERS_FIXTURE)
	const outputs = [
		(await call(getUserInfo, { my_invite_code: 'C-b' })).data.device_oaid,
		(await call(updateUserInfo, { _id: 'b', nickname: 'y' })).data.device_oaid,
		...(await call(invitationRecords, { userId: 'a' })).data.list.map((item) => item.device_oaid),
		(await call(myInviterInfo, { userId: 'b' })).data.inviterInfo.device_oaid
	]
	for (const value of outputs) assert.ok(value === undefined || !FRAGMENT.test(value), value)
})

test('旧版 App 解析与显示：各接口返回的 device_oaid 按 App 的写法截取都不会越界，侧边栏照常显示', async () => {
	fake.reset(USERS_FIXTURE)
	const values = [
		(await call(getUserInfo, { _id: 'b' })).data.device_oaid,
		(await call(getUserInfo, { my_invite_code: 'C-b' })).data.device_oaid,
		(await call(updateUserInfo, { _id: 'b', nickname: 'z' })).data.device_oaid,
		...(await call(invitationRecords, { userId: 'a' })).data.list.map((item) => item.device_oaid),
		(await call(myInviterInfo, { userId: 'b' })).data.inviterInfo.device_oaid
	]
	for (const value of values) renderLikeLegacyApp(value)
	assert.strictEqual(renderLikeLegacyApp('b-0****cdef').sidebar, 'b-0****cdef', '本人侧边栏仍显示前 3 后 4 位')
	assert.strictEqual(renderLikeLegacyApp('****').sidebar, '****')
	assert.throws(() => renderLikeLegacyApp(''), /StringIndexOutOfBounds/, '对照：空串会让旧版闪退，所以不能用空串')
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
