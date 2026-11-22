/**
 * LEGACY-1 改库脚本（scripts/mongodb/legacy-1-app-config.mongosh.js）的行为测试，本地 Node 直接运行，不连接数据库：
 *   node scripts/tests/legacy-1-app-config.test.js
 *
 * 用内存假集合模拟 mongosh 同步风格的 find().toArray() / findOne / updateOne。备份写到项目内已被 git 忽略的
 * unpackage/ 下的临时目录（不用系统临时目录，它在用户目录下），运行结束后删除。
 * 验证：默认只试运行；APPLY 时先备份再按原值条件写入并回读；重复执行无写入；文档数不为 1、字段异常、
 * 试运行后被改动、回读不一致时中止；按备份回退只写回两个字段。
 * 另外按旧版 App 的规则核对目标值：版本号字符串比较大于旧版本，分享文案的下载链接占位符能被替换。
 */
'use strict'

const assert = require('assert')
const fs = require('fs')
const path = require('path')

const PROJECT_ROOT = path.resolve(__dirname, '..', '..')
const { run, TARGET } = require(path.join(PROJECT_ROOT, 'scripts', 'mongodb', 'legacy-1-app-config.mongosh.js'))

fs.mkdirSync(path.join(PROJECT_ROOT, 'unpackage'), { recursive: true })
const TEMP_ROOT = fs.mkdtempSync(path.join(PROJECT_ROOT, 'unpackage', 'legacy-1-test-'))

const ORIGINAL = {
	_id: 'cfg-1',
	app_version: '1.0.6',
	app_download_link: 'https://wwey.lanzouu.com/ubear1',
	app_share_content: '旧文案：$App下载链接$，邀请码 `$你的邀请码$`，双方各得 7 天 VIP',
	app_home_notice: '首页公告'
}

/** 内存假集合。hooks.beforeUpdate 可在写入前改动文档，模拟并发修改；hooks.ignoreUpdate 模拟写入未生效。 */
function createCollection(docs) {
	const state = { docs: docs.map((doc) => ({ ...doc })), updates: [], hooks: {} }
	const matches = (doc, filter) => Object.entries(filter).every(([key, value]) => doc[key] === value)
	return {
		state,
		find: () => ({ toArray: () => state.docs.map((doc) => ({ ...doc })) }),
		findOne: (filter) => {
			const doc = state.docs.find((item) => matches(item, filter))
			return doc ? { ...doc } : null
		},
		updateOne: (filter, update) => {
			if (state.hooks.beforeUpdate) state.hooks.beforeUpdate(state.docs)
			state.updates.push({ filter, update })
			const doc = state.docs.find((item) => matches(item, filter))
			if (!doc) return { matchedCount: 0, modifiedCount: 0 }
			if (!state.hooks.ignoreUpdate) Object.assign(doc, update.$set)
			return { matchedCount: 1, modifiedCount: 1 }
		}
	}
}

let tick = Date.parse('2026-12-01T00:00:00Z')
function exec(collection, { apply = false, restoreFrom = '', backupDir } = {}) {
	const lines = []
	const result = run({
		collection, apply, restoreFrom, now: tick++, fs, path, backupDir,
		ejson: { stringify: (doc) => JSON.stringify(doc, null, 2), parse: (text) => JSON.parse(text) },
		log: (line) => lines.push(line)
	})
	return { result, output: lines.join('\n') }
}
const tempDir = () => fs.mkdtempSync(path.join(TEMP_ROOT, 'case-'))
const backups = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir) : [])

const tests = []
const test = (name, fn) => tests.push({ name, fn })

test('目标值符合旧版 App 规则：版本号字符串比较大于旧版本；分享文案的下载链接占位符会被替换', () => {
	assert.strictEqual(TARGET.app_version, '1.3.0')
	for (const installed of ['1.0.6', '1.0.5', '1.0.0']) assert.ok(TARGET.app_version > installed, installed)
	// 与旧版 App ShareAppDialog.kt 的 processShareContent 相同：含“下载链接”/“邀请码”的 $...$ 被替换
	const shared = TARGET.app_share_content
		.replace(/\$(.*邀请码.*)\$/g, 'ABC123')
		.replace(/\$(.*下载链接.*)\$/g, 'https://wwey.lanzouu.com/ubear1')
	assert.ok(shared.includes('https://wwey.lanzouu.com/ubear1'))
	assert.ok(!shared.includes('$'), '替换后不应残留占位符')
	assert.ok(!/VIP|邀请码/.test(TARGET.app_share_content), '新文案不应再承诺邀请奖励')
})

test('默认试运行：打印现值与将写的值，不写库、不写备份', () => {
	const collection = createCollection([ORIGINAL])
	const dir = path.join(tempDir(), 'backup')
	const { result, output } = exec(collection, { backupDir: dir })
	assert.deepStrictEqual(result, { status: 'dry-run', changes: ['app_version', 'app_share_content'] })
	assert.ok(output.includes('现值："1.0.6"') && output.includes('写入："1.3.0"'), output)
	assert.deepStrictEqual(collection.state.updates, [])
	assert.ok(!fs.existsSync(dir), '试运行不应创建备份目录')
})

test('APPLY：先备份完整原文档，再按原值条件写入两个字段，回读一致；其他字段不动', () => {
	const collection = createCollection([ORIGINAL])
	const dir = tempDir()
	collection.state.hooks.beforeUpdate = () => assert.strictEqual(backups(dir).length, 1, '写库前备份应已落盘')
	const { result } = exec(collection, { apply: true, backupDir: dir })
	assert.strictEqual(result.status, 'written')
	assert.deepStrictEqual(JSON.parse(fs.readFileSync(result.backupFile, 'utf8')), ORIGINAL)
	assert.deepStrictEqual(collection.state.updates, [{
		filter: { _id: 'cfg-1', app_version: '1.0.6', app_share_content: ORIGINAL.app_share_content },
		update: { $set: { app_version: TARGET.app_version, app_share_content: TARGET.app_share_content } }
	}])
	assert.deepStrictEqual(collection.state.docs[0], { ...ORIGINAL, ...TARGET })
})

test('重复执行：已是目标值时不写库、不再备份', () => {
	const collection = createCollection([{ ...ORIGINAL, ...TARGET }])
	const dir = tempDir()
	const { result } = exec(collection, { apply: true, backupDir: dir })
	assert.deepStrictEqual(result, { status: 'unchanged', changes: [] })
	assert.deepStrictEqual(collection.state.updates, [])
	assert.deepStrictEqual(backups(dir), [])
})

test('只改了一个字段时只写这个字段', () => {
	const collection = createCollection([{ ...ORIGINAL, app_share_content: TARGET.app_share_content }])
	const { result } = exec(collection, { apply: true, backupDir: tempDir() })
	assert.deepStrictEqual(result.changes, ['app_version'])
	assert.deepStrictEqual(collection.state.updates[0].update, { $set: { app_version: '1.3.0' } })
})

test('文档数不为 1 时中止，不写库', () => {
	for (const docs of [[], [ORIGINAL, { ...ORIGINAL, _id: 'cfg-2' }]]) {
		const collection = createCollection(docs)
		assert.throws(() => exec(collection, { apply: true, backupDir: tempDir() }), /应正好 1 个文档/)
		assert.deepStrictEqual(collection.state.updates, [])
	}
})

test('字段不是字符串时中止，不写库', () => {
	const collection = createCollection([{ ...ORIGINAL, app_version: 106 }])
	assert.throws(() => exec(collection, { apply: true, backupDir: tempDir() }), /app_version 不是字符串/)
	assert.deepStrictEqual(collection.state.updates, [])
})

test('试运行后文档被别人改动：写入条件不匹配，报错且不覆盖对方的修改', () => {
	const collection = createCollection([ORIGINAL])
	collection.state.hooks.beforeUpdate = (docs) => { docs[0].app_version = '1.0.7' }
	assert.throws(() => exec(collection, { apply: true, backupDir: tempDir() }), /写入条件不匹配/)
	assert.strictEqual(collection.state.docs[0].app_version, '1.0.7')
	assert.strictEqual(collection.state.docs[0].app_share_content, ORIGINAL.app_share_content)
})

test('写入后回读不一致时报错', () => {
	const collection = createCollection([ORIGINAL])
	collection.state.hooks.ignoreUpdate = true
	assert.throws(() => exec(collection, { apply: true, backupDir: tempDir() }), /回读核对不一致/)
})

test('回退：按写入前的备份试运行、再写回两个字段，写回前同样备份当前文档', () => {
	const collection = createCollection([ORIGINAL])
	const dir = tempDir()
	const { result: written } = exec(collection, { apply: true, backupDir: dir })
	collection.state.docs[0].app_home_notice = '上线后改过的公告'

	const preview = exec(collection, { restoreFrom: written.backupFile, backupDir: dir })
	assert.deepStrictEqual(preview.result, { status: 'dry-run', changes: ['app_version', 'app_share_content'] })
	assert.strictEqual(collection.state.docs[0].app_version, '1.3.0', '回退试运行不应写库')

	const { result: restored } = exec(collection, { apply: true, restoreFrom: written.backupFile, backupDir: dir })
	assert.strictEqual(restored.status, 'written')
	assert.deepStrictEqual(collection.state.docs[0], { ...ORIGINAL, app_home_notice: '上线后改过的公告' }, '只写回两个字段')
	assert.strictEqual(backups(dir).length, 2, '写回前应再备份一次')
})

test('回退：备份文件的 _id 与库里文档不一致时中止', () => {
	const dir = tempDir()
	const file = path.join(dir, 'other.json')
	fs.writeFileSync(file, JSON.stringify({ ...ORIGINAL, _id: 'cfg-x' }))
	const collection = createCollection([{ ...ORIGINAL, ...TARGET }])
	assert.throws(() => exec(collection, { apply: true, restoreFrom: file, backupDir: dir }), /_id/)
	assert.deepStrictEqual(collection.state.updates, [])
})

test('备份文件已存在时不覆盖，也不写库', () => {
	const collection = createCollection([ORIGINAL])
	const dir = tempDir()
	const now = tick
	fs.writeFileSync(path.join(dir, `system-app-config-${new Date(now).toISOString().replace(/[:.]/g, '-')}.json`), '旧备份')
	assert.throws(() => exec(collection, { apply: true, backupDir: dir }), /EEXIST/)
	assert.deepStrictEqual(collection.state.updates, [])
})

let failed = 0
for (const { name, fn } of tests) {
	try {
		fn()
		console.log(`ok   ${name}`)
	} catch (error) {
		failed++
		console.log(`FAIL ${name}\n     ${error && error.stack ? error.stack.split('\n').slice(0, 3).join('\n     ') : error}`)
	}
}
fs.rmSync(TEMP_ROOT, { recursive: true, force: true })
console.log(`\n${tests.length - failed}/${tests.length} 通过`)
process.exit(failed ? 1 : 0)
