'use strict'

/**
 * 旧版发出播放地址前的统一判断与每日计数（LEGACYPLAY-1，甲方 2026-12-02）。
 *
 * 背景：有人用旧版永久账号拿到接口、反编译 APK 做了破解版，实际都用自己的账号播放。旧版播放只凭请求体里的 user_id 认人，
 * 所以改为只放行“现在落在真实付费时间线内”的账号（规则见 ./paid-timeline.js），并给每个账号每天设上限：
 * 破解版改用某个真实付费账号的 ID 共用时，会很快撞到上限。
 *
 * 用法：按会员放行内容的接口在查出用户、判断完封禁之后调用 acquirePaidPlay，allowed 为 true 才去取地址；
 * 取地址失败时调用返回的 release 退回这次计数。
 */

const {
	dbCmd,
	paymentOrderCollection,
	dailyPlayCountCollection
} = require('./constants')

const {
	DAY_MS,
	BEIJING_OFFSET_MS,
	PaidTimelineError,
	computePaidEnd
} = require('./paid-timeline')

/**
 * 能播放的账号每天（北京时间自然日）最多成功取地址的次数。用户 2026-12-02 定 150。
 * 旧库没有按人按天的播放记录（yike-album-files-m3u8file.read_count 是每个视频的总数），上线一周后由调度按
 * user-daily-play-counts 的真实分布再调。
 */
const DAILY_PLAY_LIMIT = 150

/** user-daily-play-counts 的保留天数：北京日期早于“今天往前 30 天”的记录由 app-photo-baidu 的定时触发删除。 */
const DAILY_PLAY_RETENTION_DAYS = 30

/** 没有真实付款、付费期已过或不是会员时的提示（旧版 App 直接显示 message）。 */
const PAID_PLAY_DENIED_MESSAGE = '为防破解盗用，旧版已暂停播放，请更新到新版熊多多'

/** 当天已满 DAILY_PLAY_LIMIT 次时的提示。 */
const DAILY_LIMIT_MESSAGE = `今天已播放 ${DAILY_PLAY_LIMIT} 次，达到上限，请明天再看`

/** ms 所在的北京日期，如 "2026-12-02"，作为每日计数的日期键（同格式的字符串按字典序比较即按日期先后）。 */
function beijingDay(ms) {
	return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10)
}

/** 查账号的已支付会员订单：条件与 legacy-migration-api 的 user-orders 相同，走 user-payment-orders 的 user_id_total_fee 索引。 */
async function findPaidOrders(userId) {
	const result = await paymentOrderCollection
		.where({ user_id: userId, order_type: 1, status: 1, total_fee: dbCmd.gt(0) })
		.field({ out_trade_no: true, total_fee: true, status: true, create_time: true })
		.limit(1000)
		.get()
	return result.data
}

/**
 * 给账号当天的播放次数加 1；已到上限时不加，只给被挡次数 blocked_count 加 1。
 * 用条件更新（play_count < 上限）原子自增，并发请求也不会超过上限。当天第一次播放时新建记录；两个请求同时新建时，
 * 唯一索引 day_user_id 会拒绝后一个，后一个改为在已有记录上再走一遍。
 * @returns {Promise<boolean>} true 表示已计入；false 表示当天已到上限
 * @throws 数据库读写失败（新建失败且当天记录仍不存在时，抛出新建时的错误）
 */
async function reserveDailyPlay(userId, day, now) {
	const key = { user_id: userId, day }
	const increase = async () => (await dailyPlayCountCollection
		.where({ ...key, play_count: dbCmd.lt(DAILY_PLAY_LIMIT) })
		.update({ play_count: dbCmd.inc(1), update_time: now })).updated > 0
	const markBlocked = async () => (await dailyPlayCountCollection
		.where({ ...key, play_count: dbCmd.gte(DAILY_PLAY_LIMIT) })
		.update({ blocked_count: dbCmd.inc(1), update_time: now })).updated > 0

	if (await increase()) return true
	if (await markBlocked()) return false
	try {
		await dailyPlayCountCollection.add({ ...key, play_count: 1, blocked_count: 0, create_time: now, update_time: now })
		return true
	} catch (error) {
		if (await increase()) return true
		if (await markBlocked()) return false
		throw error
	}
}

/** 取地址失败时退回 reserveDailyPlay 计入的 1 次。退回失败只记日志：该账号当天多算 1 次（偏严），不影响本次给 App 的失败提示。 */
async function releaseDailyPlay(userId, day) {
	try {
		await dailyPlayCountCollection
			.where({ user_id: userId, day, play_count: dbCmd.gt(0) })
			.update({ play_count: dbCmd.inc(-1), update_time: Date.now() })
	} catch (error) {
		console.error(`[paid-play] 退回账号 ${userId} ${day} 的播放计数失败`, error)
	}
}

/**
 * 判断账号现在能否取播放地址，能的话先占用当天的 1 次。依次检查：
 * 1. vip 为 true 且 vip_expire_date 未过（原有的会员条件，不满足的不查订单）；非会员的免费观看次数不再放行；
 * 2. 付费截止（./paid-timeline.js 的 computePaidEnd）晚于现在：没有付费订单、付费期已过（之后靠邀请、人工调整或永久会员拉长）的都不放行；
 * 3. 当天未满 DAILY_PLAY_LIMIT 次。
 * @param {object} userInfo user-accounts 记录（_id、vip、vip_expire_date），调用方已确认存在且未封禁
 * @returns {Promise<{allowed: true, release: () => Promise<void>} | {allowed: false, message: string}>}
 *   allowed 为 false 时 message 是给 App 显示的提示；为 true 时取地址失败必须调用 release 退回计数（release 不会抛错）
 * @throws 查订单或写计数时数据库失败
 */
async function acquirePaidPlay(userInfo) {
	const now = Date.now()
	const denied = { allowed: false, message: PAID_PLAY_DENIED_MESSAGE }
	if (!userInfo.vip || !(userInfo.vip_expire_date > now)) return denied

	let paidEnd
	try {
		paidEnd = computePaidEnd(userInfo.vip_expire_date, await findPaidOrders(userInfo._id))
	} catch (error) {
		if (!(error instanceof PaidTimelineError)) throw error
		// 新版迁移遇到同样的订单也会整体失败。2026-12-02 旧库里这类订单（未配置的套餐价）都在 2024 年，对应账号早已过期
		console.error(`[paid-play] 账号 ${userInfo._id} 的付费订单不符合新版迁移规则，按没有真实付款处理：${error.message}`)
		return denied
	}
	if (!(paidEnd > now)) return denied

	const day = beijingDay(now)
	if (!(await reserveDailyPlay(userInfo._id, day, now))) {
		return { allowed: false, message: DAILY_LIMIT_MESSAGE }
	}
	return { allowed: true, release: () => releaseDailyPlay(userInfo._id, day) }
}

/**
 * 删除北京日期早于“今天往前 DAILY_PLAY_RETENTION_DAYS 天”的每日计数记录（今天是 12-02 时删 11-02 之前的）。
 * 由 app-photo-baidu 的定时触发 _timing 调用；按 day 范围删除，走唯一索引 day_user_id 的前缀。
 * @returns {Promise<number>} 删除的条数
 */
async function removeExpiredDailyPlayCounts() {
	const result = await dailyPlayCountCollection
		.where({ day: dbCmd.lt(beijingDay(Date.now() - DAILY_PLAY_RETENTION_DAYS * DAY_MS)) })
		.remove()
	return result.deleted
}

module.exports = {
	DAILY_PLAY_LIMIT,
	acquirePaidPlay,
	removeExpiredDailyPlayCounts
}
