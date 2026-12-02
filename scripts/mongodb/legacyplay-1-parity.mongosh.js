/**
 * LEGACYPLAY-1 对拍脚本（mongosh，只读）：旧版播放前的“真实付费截止”与新版迁移规则逐账号比对。
 *
 * 对旧库所有有付费会员订单（user-payment-orders 中 order_type=1、status=1、total_fee>0）的账号，分别用
 * - 旧版 uniCloud-aliyun/cloudfunctions/app-photo-baidu/common/paid-timeline.js 的 computePaidEnd，
 * - 新版 xdd-kefu-webscoket 的 legacy-migration/module/rules.js（selectMigratablePaidOrders → transformLegacyOrders → planPaidTimeMigration）
 * 算付费截止，三项都必须一致，否则列为不一致：
 * 1. 能否算出：一边抛错（订单不符合规则）另一边也必须抛错；
 * 2. 付费截止：基准时间取 0 时，新版 legacyVipEndTime 大于 0 的必须与旧版完全相等；为 0（会员到期早于第一笔下单，没有付费时长）的，
 *    旧版结果必须不晚于最早的下单时间；
 * 3. 现在能否播放：基准时间取现在时，新版 legacyVipEndTime 大于 0（现在之后还有付费时长）当且仅当旧版付费截止 > 现在。
 *
 * 运行（在项目根目录执行，需要 mongosh 2.x）：
 *   mongosh --nodb --quiet scripts/mongodb/legacyplay-1-parity.mongosh.js
 * 可选环境变量：
 *   DOTENV_PATH     连接配置 .env 的路径，默认项目根目录的 .env（在 worktree 里运行时指向主检出的 .env）
 *   NEW_RULES_PATH  新版 rules.js 的路径，默认 G:/HBuilerX_Project/xdd-kefu-webscoket/uniCloud-alipay/cloudfunctions/legacy-migration/module/rules.js
 * 连接配置与 create-indexes.mongosh.js 相同（DATABASE_URL、DATABASE_USER、DATABASE_PASSWORD、DATABASE_NAME，库名默认 tddlegacy）。
 * 只做查询，不写任何数据；不输出连接串、账号、密码、手机号和设备号。不一致数不为 0 时以非 0 退出。
 */

(() => {
	'use strict'

	const fs = require('fs')
	const path = require('path')

	if (typeof __dirname !== 'string') {
		throw new Error('请以文件方式运行：mongosh --nodb --quiet scripts/mongodb/legacyplay-1-parity.mongosh.js')
	}
	const projectRoot = path.resolve(__dirname, '..', '..')
	const dotEnvPath = process.env.DOTENV_PATH || path.join(projectRoot, '.env')
	const newRulesPath = process.env.NEW_RULES_PATH
		|| 'G:/HBuilerX_Project/xdd-kefu-webscoket/uniCloud-alipay/cloudfunctions/legacy-migration/module/rules.js'

	const legacy = require(path.join(projectRoot, 'uniCloud-aliyun/cloudfunctions/app-photo-baidu/common/paid-timeline.js'))
	const rules = require(newRulesPath)

	/** 解析 .env：忽略空行和 # 注释行，去掉值两端成对的引号（与 create-indexes.mongosh.js 相同）。 */
	function readDotEnv(filePath) {
		if (!fs.existsSync(filePath)) {
			throw new Error(`未找到 ${filePath}，请参照 .env.example 创建并填写连接配置`)
		}
		const result = {}
		for (const rawLine of fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
			const line = rawLine.trim()
			if (!line || line.startsWith('#')) continue
			const separatorIndex = line.indexOf('=')
			if (separatorIndex <= 0) continue
			let value = line.slice(separatorIndex + 1).trim()
			if (/^(['"]).*\1$/.test(value)) value = value.slice(1, -1)
			result[line.slice(0, separatorIndex).trim()] = value
		}
		return result
	}

	/** 生成连接串：DATABASE_URL 已带凭据时原样返回，否则拼入编码后的账号密码（与 create-indexes.mongosh.js 相同）。 */
	function buildConnectionUri(url, user, password) {
		const match = /^(mongodb(?:\+srv)?:\/\/)([^/?]*)(.*)$/.exec(url)
		if (!match) throw new Error('DATABASE_URL 必须以 mongodb:// 或 mongodb+srv:// 开头')
		const [, scheme, authority, rest] = match
		if (authority.includes('@') || !user || !password) return url
		return `${scheme}${encodeURIComponent(user)}:${encodeURIComponent(password)}@${authority}${rest}`
	}

	function connect() {
		const dotEnv = readDotEnv(dotEnvPath)
		const config = name => dotEnv[name] || process.env[name] || ''
		const url = config('DATABASE_URL')
		const user = config('DATABASE_USER')
		const password = config('DATABASE_PASSWORD')
		if (!url) throw new Error('.env 中未配置 DATABASE_URL')
		const uri = buildConnectionUri(url, user, password)
		const secrets = [uri, url, password, password && encodeURIComponent(password)].filter(Boolean)
		const redact = text => secrets.reduce((result, secret) => result.split(secret).join('***'), String(text))
		try {
			return new Mongo(uri).getDB(config('DATABASE_NAME') || 'tddlegacy')
		} catch (error) {
			throw new Error(`连接失败：${redact(error.message)}`)
		}
	}

	/** 运行一个函数，返回 { value } 或 { error }，用来比对两边是否同样抛错。 */
	function attempt(fn) {
		try {
			return { value: fn() }
		} catch (error) {
			return { error: error.message }
		}
	}

	const beijing = ms => (ms > 0 ? new Date(ms + legacy.BEIJING_OFFSET_MS).toISOString().slice(0, 19).replace('T', ' ') : String(ms))

	function main() {
		const db = connect()
		const now = Date.now()
		const orders = db.getCollection('user-payment-orders')
			.find(
				{ order_type: 1, status: 1, total_fee: { $gt: 0 } },
				{ _id: 1, user_id: 1, body: 1, pay_type: 1, out_trade_no: 1, total_fee: 1, status: 1, day_count: 1, create_time: 1 }
			)
			.toArray()
		const ordersByUser = new Map()
		for (const order of orders) {
			// 新版经 legacy-migration-api 拿到的是 JSON：_id 为字符串
			const plain = { ...order, _id: String(order._id) }
			const userId = String(order.user_id)
			if (!ordersByUser.has(userId)) ordersByUser.set(userId, [])
			ordersByUser.get(userId).push(plain)
		}
		const userIds = [...ordersByUser.keys()]
		const users = new Map(db.getCollection('user-accounts')
			.find({ _id: { $in: userIds.map(id => ObjectId(id)) } }, { _id: 1, my_invite_code: 1, vip_expire_date: 1 })
			.toArray()
			.map(user => [String(user._id), user]))

		const mismatches = []
		let bothFailed = 0
		let missingUser = 0
		for (const userId of userIds) {
			const user = users.get(userId)
			if (!user) {
				missingUser++
				continue
			}
			const userOrders = ordersByUser.get(userId)
			// legacy-migration-api user-info 把空的 vip_expire_date 返回成 0
			const vipExpireDate = user.vip_expire_date == null ? 0 : user.vip_expire_date
			const mine = attempt(() => legacy.computePaidEnd(vipExpireDate, userOrders))
			const theirs = claimTime => attempt(() => {
				const transformed = rules.transformLegacyOrders(rules.selectMigratablePaidOrders(userOrders), 'parity-user')
				return rules.planPaidTimeMigration({ vip_expire_date: vipExpireDate }, transformed, 0, claimTime).legacyVipEndTime
			})
			const fromZero = theirs(0)
			const fromNow = theirs(now)
			const report = reason => mismatches.push({
				invite_code: user.my_invite_code,
				user_id: userId,
				reason,
				legacy: mine.error ? `抛错：${mine.error}` : beijing(mine.value),
				new_claim0: fromZero.error ? `抛错：${fromZero.error}` : beijing(fromZero.value),
				new_claimNow: fromNow.error ? `抛错：${fromNow.error}` : beijing(fromNow.value),
			})

			if (Boolean(mine.error) !== Boolean(fromZero.error) || Boolean(fromZero.error) !== Boolean(fromNow.error)) {
				report('一边抛错一边没有')
				continue
			}
			if (mine.error) {
				bothFailed++
				continue
			}
			const earliest = Math.min(...userOrders.map(order => rules.normalizeTimestamp(order.create_time, 'create_time')))
			if (fromZero.value > 0 ? fromZero.value !== mine.value : mine.value > earliest) {
				report('付费截止不同')
				continue
			}
			if ((fromNow.value > 0) !== (mine.value > now)) {
				report('现在能否播放不同')
			}
		}

		print(`对拍时间（北京时间）：${beijing(now)}`)
		print(`有付费会员订单的账号 ${userIds.length} 个（订单 ${orders.length} 笔），用户表中找不到的 ${missingUser} 个已跳过`)
		print(`比对 ${userIds.length - missingUser} 个：两边都因订单不符合规则而算不出的 ${bothFailed} 个，不一致 ${mismatches.length} 个`)
		mismatches.forEach(item => print(JSON.stringify(item)))
		if (mismatches.length > 0) throw new Error(`存在 ${mismatches.length} 个不一致`)
	}

	main()
})()
