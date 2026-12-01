/**
 * LEGACY-1 新版上线当天的旧库改动（mongosh）：改 system-app-config 的版本号与分享文案。
 *
 * 改什么、为什么：
 *   app_version        '1.0.6' → 蓝奏云链接上那个新版 apk 的版本号（默认 '1.3.0'；用环境变量 APP_VERSION 指定，如 APP_VERSION=1.5.0，
 *                      新版换包后再用新版本号跑一次即可，分享文案已是目标值时只改版本号）。旧版 App 首页的「点击更新」条用字符串比较
 *                      app_version > 本机 versionName（见旧版 App CheckForUpdates.kt），所以只接受 x.y.z 且按字符串大于 '1.0.6' 的值，
 *                      更新条显示“点击更新 熊多多 v<app_version>”，点击打开 app_download_link。
 *   app_share_content  原文案承诺“输入邀请码双方都得 7 天 VIP”，旧版停止邀请奖励后改为新版下载引导。
 *                      保留 $App下载链接$ 占位符：旧版 App 分享时会把含“下载链接”的 $...$ 替换成 app_download_link。
 *   app_download_link  不改：新版 apk 上线当天覆盖到旧版使用的同一个蓝奏云链接。
 *
 * 运行方式（在项目根目录执行，需要 mongosh 2.x）：
 *   试运行（默认，只读）：mongosh --nodb --quiet scripts/mongodb/legacy-1-app-config.mongosh.js
 *   正式写入：额外设置 APPLY=1
 *     Git Bash：   APPLY=1 mongosh --nodb --quiet scripts/mongodb/legacy-1-app-config.mongosh.js
 *     PowerShell：$env:APPLY='1'; mongosh --nodb --quiet scripts/mongodb/legacy-1-app-config.mongosh.js
 *                 （该变量会保留到窗口关闭，用完执行 Remove-Item Env:APPLY）
 *   回退：设置 RESTORE_FROM=<本脚本写入前的备份文件>，先试运行看将写回的值，再加 APPLY=1 写回。
 *         只写回本脚本改动的两个字段，写回前同样先备份当前文档。
 *
 * 连接配置与 create-indexes.mongosh.js 相同：读取项目根目录 .env（DATABASE_URL / DATABASE_USER / DATABASE_PASSWORD / DATABASE_NAME），
 * 不输出连接串、账号和密码。
 *
 * 写入约定：
 * - system-app-config 必须正好 1 个文档（旧版 App 的 app-config 接口只返回第一个文档），否则中止。
 * - 写入前把完整文档以 Extended JSON（保留 ObjectId）写入 BACKUP_DIR，文件已存在或写失败即中止，不写库。
 * - 写入条件是“_id 相同，且要改的字段仍等于试运行读到的值”；期间被别人改过时不写入并报错。
 * - 写入后回读核对，不一致时以非 0 退出。
 */
'use strict'

const BACKUP_DIR = 'G:\\XDD-card-evidence\\_backups\\LEGACY-1'
const DEFAULT_DATABASE_NAME = 'tddlegacy'
const COLLECTION_NAME = 'system-app-config'

/** 上线当天要写入的值。键即本脚本会改动（以及回退时会写回）的全部字段。 */
const TARGET = {
	app_version: '1.3.0',
	app_share_content: '🎉 熊多多新版上线了！\n\n用浏览器打开下面的链接，下载安装新版：\n$App下载链接$\n\n旧版已停止更新，也不再开通会员，请直接安装新版。'
}
const FIELDS = Object.keys(TARGET)

/**
 * 执行一次试运行或写入，返回结果摘要（供测试断言）。不直接依赖 mongosh 全局对象，便于用假集合测试。
 * @param {Object} deps
 * @param {Object} deps.collection  集合，需支持 find().toArray()、findOne、updateOne（mongosh 同步风格）
 * @param {boolean} deps.apply      true 才写库
 * @param {string} [deps.restoreFrom] 回退用的备份文件路径；为空时写入 TARGET
 * @param {number} deps.now         当前时间戳，用于备份文件名
 * @param {Object} deps.fs          Node fs
 * @param {Object} deps.path        Node path
 * @param {string} deps.backupDir   备份目录
 * @param {Object} deps.ejson       { stringify(doc): string, parse(text): Object }，需保留 ObjectId 类型
 * @param {Function} deps.log       输出一行文字
 * @returns {{ status: 'unchanged' | 'dry-run' | 'written', changes: string[], backupFile?: string }}
 * @throws 文档数不为 1、字段不是字符串、备份失败、写入条件不匹配或回读不一致时抛错
 */
function run({ collection, apply, restoreFrom, now, fs, path, backupDir, ejson, log }) {
	const docs = collection.find({}).toArray()
	if (docs.length !== 1) throw new Error(`${COLLECTION_NAME} 应正好 1 个文档，实际 ${docs.length} 个，未做任何写入`)
	const current = docs[0]

	let target = TARGET
	if (restoreFrom) {
		const backup = ejson.parse(fs.readFileSync(restoreFrom, 'utf8'))
		if (String(backup._id) !== String(current._id)) {
			throw new Error(`备份文件的 _id（${backup._id}）与库里的文档（${current._id}）不一致，未做任何写入`)
		}
		target = Object.fromEntries(FIELDS.map((field) => [field, backup[field]]))
	}
	for (const field of FIELDS) {
		if (typeof current[field] !== 'string') throw new Error(`库里的 ${field} 不是字符串，未做任何写入`)
		if (typeof target[field] !== 'string') throw new Error(`要写入的 ${field} 不是字符串，未做任何写入`)
	}

	log(`文档 _id：${current._id}`)
	const changes = FIELDS.filter((field) => current[field] !== target[field])
	for (const field of FIELDS) {
		log(`\n${field}${changes.includes(field) ? '' : '（不变）'}`)
		log(`  现值：${JSON.stringify(current[field])}`)
		if (changes.includes(field)) log(`  写入：${JSON.stringify(target[field])}`)
	}

	if (changes.length === 0) {
		log('\n全部字段已是目标值，无需写入。')
		return { status: 'unchanged', changes }
	}
	if (!apply) {
		log('\n试运行完成，未做任何写入。确认后设置 APPLY=1 再运行一次。')
		return { status: 'dry-run', changes }
	}

	fs.mkdirSync(backupDir, { recursive: true })
	const backupFile = path.join(backupDir, `${COLLECTION_NAME}-${new Date(now).toISOString().replace(/[:.]/g, '-')}.json`)
	// wx：文件已存在时报错，不覆盖之前的备份
	fs.writeFileSync(backupFile, ejson.stringify(current), { encoding: 'utf8', flag: 'wx' })
	log(`\n已备份原文档：${backupFile}`)

	const filter = { _id: current._id }
	const $set = {}
	for (const field of changes) {
		filter[field] = current[field]
		$set[field] = target[field]
	}
	const result = collection.updateOne(filter, { $set })
	if (result.matchedCount !== 1) {
		throw new Error('写入条件不匹配：试运行后文档已被改动，本次未写入。请重新试运行核对现值')
	}

	const after = collection.findOne({ _id: current._id })
	const mismatched = FIELDS.filter((field) => !after || after[field] !== target[field])
	if (mismatched.length > 0) throw new Error(`回读核对不一致：${mismatched.join('、')}。原文档备份在 ${backupFile}`)
	log(`写入完成，回读核对一致：${changes.join('、')}`)
	return { status: 'written', changes, backupFile }
}

/** 解析 .env：忽略空行和 # 注释行，去掉值两端成对的引号；不支持行尾注释和多行值。与 create-indexes.mongosh.js 相同。 */
function readDotEnv(fs, filePath) {
	if (!fs.existsSync(filePath)) {
		throw new Error(`未找到 ${filePath}，请参照 .env.example 创建并填写连接配置`)
	}
	const result = {}
	const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '')
	for (const rawLine of text.split(/\r?\n/)) {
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

/** 生成连接串：DATABASE_URL 已带凭据时原样返回，否则把编码后的账号密码拼进去。与 create-indexes.mongosh.js 相同。 */
function buildConnectionUri(url, user, password) {
	const match = /^(mongodb(?:\+srv)?:\/\/)([^/?]*)(.*)$/.exec(url)
	if (!match) throw new Error('DATABASE_URL 必须以 mongodb:// 或 mongodb+srv:// 开头')
	const [, scheme, authority, rest] = match
	if (authority.includes('@') || !user || !password) return url
	return `${scheme}${encodeURIComponent(user)}:${encodeURIComponent(password)}@${authority}${rest}`
}

function main() {
	if (typeof __dirname !== 'string') {
		throw new Error('请以文件方式运行：mongosh --nodb --quiet scripts/mongodb/legacy-1-app-config.mongosh.js')
	}
	const fs = require('fs')
	const path = require('path')
	const apply = process.env.APPLY === '1'
	const restoreFrom = process.env.RESTORE_FROM || ''
	// 新版 apk 的版本号随换包变化：APP_VERSION 指定时覆盖默认值（回退时不用它，按备份写回）
	const appVersion = process.env.APP_VERSION || ''
	if (appVersion) {
		if (!/^\d+\.\d+\.\d+$/.test(appVersion) || !(appVersion > '1.0.6')) {
			throw new Error(`APP_VERSION 必须是 x.y.z，且按字符串比较大于旧版的 1.0.6（当前：${appVersion}）`)
		}
		TARGET.app_version = appVersion
	}

	const dotEnv = readDotEnv(fs, path.join(path.resolve(__dirname, '..', '..'), '.env'))
	const config = (name) => dotEnv[name] || process.env[name] || ''
	const url = config('DATABASE_URL')
	const password = config('DATABASE_PASSWORD')
	const databaseName = config('DATABASE_NAME') || DEFAULT_DATABASE_NAME
	if (!url) throw new Error('.env 中未配置 DATABASE_URL')
	const uri = buildConnectionUri(url, config('DATABASE_USER'), password)
	const secrets = [uri, url, password, password && encodeURIComponent(password)].filter(Boolean)
	const redact = (text) => secrets.reduce((result, secret) => result.split(secret).join('***'), String(text))

	print(`目标数据库：${databaseName}`)
	print(`任务：${restoreFrom ? `按备份回退 ${restoreFrom}` : `改为新版版本号 ${TARGET.app_version} 与分享文案`}`)
	print(`运行模式：${apply ? '正式写入' : '试运行（只读）'}`)

	let collection
	try {
		collection = new Mongo(uri).getDB(databaseName).getCollection(COLLECTION_NAME)
		collection.estimatedDocumentCount()
	} catch (error) {
		throw new Error(`连接失败：${redact(error.message)}`)
	}

	run({
		collection,
		apply,
		restoreFrom,
		now: Date.now(),
		fs,
		path,
		backupDir: BACKUP_DIR,
		ejson: {
			stringify: (doc) => EJSON.stringify(doc, null, 2, { relaxed: false }),
			parse: (text) => EJSON.parse(text, { relaxed: false })
		},
		log: print
	})
}

// mongosh 中直接执行（抛错时 mongosh 打印错误信息并以 1 退出）；在 Node 中被 require 时只导出，
// 供 scripts/tests/legacy-1-app-config.test.js 测试
if (typeof Mongo === 'function') {
	main()
} else {
	module.exports = { run, TARGET }
}
