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
 * 查询我的邀请人信息
 * @url GET /api/users/my-inviter-info
 * @param {String} userId 用户的ID
 * @returns {Object} 返回我的邀请人信息。邀请人的 device_oaid 完全隐藏为 ****、不返回邀请人 _id：
 *          本接口只凭 _id 就能调用，不能把别人的设备号片段或 _id（可再查到片段）交出去。旧版 App 未调用本接口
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

    let myInviterInfoResult;
    try {
        // 查询当前用户信息以获取邀请人ID
        const currentUserResult = await userCollection.doc(userId).get();
        if (currentUserResult.data.length === 1) {
            const currentUser = currentUserResult.data[0];
            // 如果当前用户有邀请人，则查询邀请人信息
            if (currentUser.inviter_uid) {
                const inviterId = currentUser.inviter_uid;
                myInviterInfoResult = await userCollection.doc(inviterId)
				.field({
					device_oaid: true
				}).get();
                if (myInviterInfoResult.data.length === 1) {
					const inviterInfo = hideDeviceOaid(myInviterInfoResult.data[0]); // 邀请人信息，设备号完全隐藏
					// 删除用户id（原先只在有设备号时才删，没有设备号的邀请人会带出 _id）
					delete inviterInfo._id
					// 构造响应体
					let response = {
						inviterInfo: inviterInfo ,// 处理后的邀请人信息，
						invite_time: currentUser.invite_time // 我受邀的时间
					};
                    return createResponse(STATE_CODE.SUCCESS, "查询邀请人信息成功", response);
                }
            }
            return createResponse(STATE_CODE.FAIL, "没有找到邀请人信息");
        }
        return createResponse(STATE_CODE.FAIL, "当前用户不存在");
    } catch (error) {
        console.error(error);
        return createResponse(STATE_CODE.ERROR, "查询邀请人信息失败");
    }
}