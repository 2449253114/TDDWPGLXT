const {
	userCollection
} = require('../../../common/constants');

const {
	STATE_CODE,
	createResponse
} = require('../../../common/response');

const {
	hideDeviceOaid
} = require('../../../common/fun');

/**
 * 查询用户的邀请记录
 * @url GET /api/users/invitation-records
 * @param {String} userId 用户的ID，必须是非空字符串（传空串时会查出所有没有邀请人的账号）
 * @returns {Object} 返回用户的邀请记录列表。每条的 device_oaid 完全隐藏为 ****：本接口只凭 _id 就能调用，
 *          邀请码加设备号片段正是新版“旧版付费账号迁移”的核对条件，不能把被邀请人的片段交给别人
 */
module.exports = async function() {
	// 获取url化时的http信息
	const httpInfo = this.getHttpInfo()
	let body = httpInfo.body // 获取客户端传递的数据，如JSON
	if (httpInfo.isBase64Encoded) { // 是否base64格式
		body = Buffer.from(body, 'base64').toString()
	}

	let userId;
	try {
		({
			userId
		} = JSON.parse(body));
	} catch (error) {
		return createResponse(STATE_CODE.FAIL, "无效的请求数据");
	}
	if (typeof userId !== 'string' || !userId) {
		return createResponse(STATE_CODE.FAIL, "缺少用户ID");
	}

	let invitationRecordsResult;
	try {
		invitationRecordsResult = await userCollection.where({
			inviter_uid: userId // 邀请人ID字段
		})
		.field({
			my_invite_code: true,
			device_oaid: true,
			invite_time: true
		})
		.orderBy('invite_time', 'desc')
		.limit(1000)
		.get(); // 获取最新的邀请列表
	} catch (error) {
		console.error(error);
		return createResponse(STATE_CODE.ERROR, "查询邀请记录失败");
	}
	
	// 构造空的响应体
	let emptyResponse = {
		total: 0,
		list: []
	}

	// 没有更多数据了
	if (invitationRecordsResult.data.length === 0) {
		return createResponse(STATE_CODE.FAIL, '没有更多数据了', emptyResponse)
	}
	
	// 处理数据：设备号完全隐藏（旧版 App 邀请页原样显示这一列，**** 不影响显示）
	let processedData = invitationRecordsResult.data.map(record => {
	  let processedRecord = hideDeviceOaid(record);
	  // 删除用户id
	  delete processedRecord._id
	  return processedRecord;
	});
	
	// 我的邀请人数
	const my_invite_count = processedData.length

	// 如果数组长度超过50，仅保留前50条数据，这样APP中就不会出现：如53-50=-3，即还差-3人获得永久VIP的错误显示的BUG
	if (processedData.length > 50) {
		processedData = processedData.slice(0, 50);
	}
	
	
	// 构造响应体
	let response = {
		total: invitationRecordsResult.data.length,// 总记录数
		list: processedData// 数据列表
	}
	
	// 返回结果
	return createResponse(STATE_CODE.SUCCESS, `查询邀请记录成功，你已邀请 ${my_invite_count} 人`, response)

}