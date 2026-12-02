'use strict'

/**
 * 旧版账号的“真实付费时间线”（LEGACYPLAY-1）：纯函数与常量，不读写数据库、不用 uniCloud 全局对象，
 * 本地测试和对拍脚本 scripts/mongodb/legacyplay-1-parity.mongosh.js 直接引用本文件。
 *
 * 规则逐项复制自新版后端仓库 xdd-kefu-webscoket 的
 * uniCloud-alipay/cloudfunctions/legacy-migration/module/rules.js：
 * LEGACY_VIP_DURATION_BY_PRICE、LEGACY_RECHARGE_GIFT_DAYS_BY_PRICE、LEGACY_RECHARGE_GIFT_START_TIME，
 * 以及 transformLegacyOrders 的订单校验和 planPaidTimeMigration 算出的“可迁移到期”。
 * 旧版后端单独部署，不能跨仓库引用，所以复制一份。两边必须一致：改任何一边都要同步另一边，并重跑对拍脚本，不一致数必须为 0。
 */

const DAY_MS = 24 * 60 * 60 * 1000
const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

/** 旧版会员套餐“价格（元）→ 套餐天数”。订单的 day_count 不可靠（有 500 元写成 500 天的），一律按价格换算。 */
const LEGACY_VIP_DURATION_BY_PRICE = Object.freeze({
	135: 30,
	175: 60,
	200: 90,
	300: 180,
	399: 270,
	500: 365,
})

/** 旧版充值赠送“价格（元）→ 赠送天数”，键与 LEGACY_VIP_DURATION_BY_PRICE 相同。 */
const LEGACY_RECHARGE_GIFT_DAYS_BY_PRICE = Object.freeze({
	135: 31,
	175: 31,
	200: 31,
	300: 62,
	399: 93,
	500: 124,
})

/** 充值赠送的起点：2025-09-01 00:00:00（北京时间），之前下单的订单没有赠送。 */
const LEGACY_RECHARGE_GIFT_START_TIME = 1756656000000

/** 订单或会员到期数据不符合新版迁移规则。新版迁移遇到同样的数据会整体失败，这里也算不出付费截止。 */
class PaidTimelineError extends Error {}

/**
 * 把毫秒、秒（小于 1e11 的按秒）、数字字符串、日期字符串或 Date 转成毫秒时间戳，与新版 normalizeTimestamp 相同。
 * @throws {PaidTimelineError} 不是正数（allowZero 时允许 0）或超出安全整数范围
 */
function normalizeTimestamp(value, fieldName, allowZero = false) {
	let timestamp

	if (value instanceof Date) {
		timestamp = value.getTime()
	} else if (typeof value === 'number') {
		timestamp = value
	} else if (typeof value === 'string') {
		const text = value.trim()
		if (!text) timestamp = NaN
		else if (/^\d+$/.test(text)) timestamp = Number(text)
		else timestamp = Date.parse(text)
	} else {
		timestamp = NaN
	}

	if (allowZero && timestamp === 0) return 0
	if (!Number.isFinite(timestamp) || timestamp <= 0) {
		throw new PaidTimelineError(`${fieldName} 格式不正确`)
	}

	if (timestamp < 100000000000) timestamp *= 1000
	timestamp = Math.trunc(timestamp)

	if (!Number.isSafeInteger(timestamp)) {
		throw new PaidTimelineError(`${fieldName} 超出有效范围`)
	}
	return timestamp
}

/** ms 所在北京日的 23:59:59（旧版后台人工设置的会员到期都是这个时刻）。 */
function endOfBeijingDay(ms) {
	return (Math.floor((ms + BEIJING_OFFSET_MS) / DAY_MS) + 1) * DAY_MS - BEIJING_OFFSET_MS - 1000
}

/**
 * 算账号的真实付费截止：
 * 1. 每笔订单按价格换算套餐天数，2025-09-01（北京时间）起下单的再加充值赠送；
 * 2. 按下单时间从早到晚首尾相接续期（同一时间按订单号排）：这笔开始 = max(上一笔到期, 下单时间)；
 * 3. 付费截止 = min(当天 23:59:59(min(时间线到期, 现在的会员到期)), 现在的会员到期)（北京时间）。
 * 与新版 planPaidTimeMigration 的“可迁移到期”相同；邀请、注册赠送、人工调整、永久会员等没有订单的时长都不计。
 *
 * @param {number|string|Date|null|undefined} vipExpireDate 用户表的 vip_expire_date，空值按 0（与 legacy-migration-api user-info 一致）
 * @param {object[]} orders 该账号 user-payment-orders 中 order_type=1、status=1、total_fee>0 的订单，
 *   需要 out_trade_no、total_fee、status、create_time
 * @returns {number} 付费截止（毫秒时间戳）；没有订单时为 0。调用方用“付费截止 > 现在”判断能否播放
 * @throws {PaidTimelineError} 订单号为空或重复、金额不是正整数或不在套餐价格表、状态不是已支付、时间格式不正确
 */
function computePaidEnd(vipExpireDate, orders) {
	if (orders.length === 0) return 0

	const seen = new Set()
	const paidOrders = orders.map(order => {
		const orderNo = order.out_trade_no == null ? '' : String(order.out_trade_no).trim()
		if (!orderNo) throw new PaidTimelineError('旧版支付订单号 不能为空')
		if (seen.has(orderNo)) throw new PaidTimelineError(`旧版支付订单号重复：${orderNo}`)
		seen.add(orderNo)

		const totalFee = Number(order.total_fee)
		if (!Number.isInteger(totalFee) || totalFee <= 0) {
			throw new PaidTimelineError(`旧版订单 ${orderNo} 的 total_fee 格式不正确`)
		}
		const payDays = LEGACY_VIP_DURATION_BY_PRICE[totalFee]
		if (!Number.isInteger(payDays)) {
			throw new PaidTimelineError(`旧版订单 ${orderNo} 的 ${totalFee} 元套餐未配置对应天数`)
		}
		if (Number(order.status) !== 1) {
			throw new PaidTimelineError(`旧版订单 ${orderNo} 不是已支付订单`)
		}
		const createTime = normalizeTimestamp(order.create_time, `旧版订单 ${orderNo} 的 create_time`)
		const giftDays = createTime >= LEGACY_RECHARGE_GIFT_START_TIME ? LEGACY_RECHARGE_GIFT_DAYS_BY_PRICE[totalFee] : 0
		return { orderNo, createTime, days: payDays + giftDays }
	})
	paidOrders.sort((a, b) => a.createTime - b.createTime || (a.orderNo < b.orderNo ? -1 : 1))

	const vipEnd = normalizeTimestamp(vipExpireDate == null ? 0 : vipExpireDate, '旧版 VIP 到期时间', true)
	let timelineEnd = 0
	for (const order of paidOrders) {
		timelineEnd = Math.max(timelineEnd, order.createTime) + order.days * DAY_MS
	}
	return Math.min(endOfBeijingDay(Math.min(timelineEnd, vipEnd)), vipEnd)
}

module.exports = {
	DAY_MS,
	BEIJING_OFFSET_MS,
	PaidTimelineError,
	computePaidEnd,
}
