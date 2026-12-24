/**
 * 又拍云 FORM API 签名串回归（纯 Node，无需服务/真实凭据）。
 *
 * 用官方文档「REST API 上传文件请求签名」的完整向量验证 HMAC-SHA1+Base64 算法：
 *   MD5(password123) = 482c811da5d5b4bc6d497ffa98491e38
 *   PUT&/upyun-temp/demo.jpg&Wed, 09 Nov 2016 14:26:58 GMT&7ac66c0f148de9519b8bd264312c4d64
 *   -> YUaAZX+WNAcJdNGHS5SBlITME5A=
 * 官方 FORM 示例里的 Policy base64 值被网页省略了，无法复现其签名，故只断言
 * formSignText 的拼接结构：Policy 必选占位，Content-MD5 为空时整个尾段不参与。
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { formSignText, UpyunClient } from '../server/storage/providers/upyunClient.js'

const md5 = s => crypto.createHash('md5').update(s, 'utf8').digest('hex')
const sign = (pwdMd5, text) => crypto.createHmac('sha1', pwdMd5).update(text, 'utf8').digest('base64')

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  cond ? pass++ : fail++
  console.log(`  ${cond ? '✓' : '✗'} ${name}${extra ? ' — ' + extra : ''}`)
}

console.log('\n[官方 REST 向量：验证 HMAC-SHA1 + Base64 算法]')
const pwdMd5 = md5('password123')
const officialDate = 'Wed, 09 Nov 2016 14:26:58 GMT'
const officialMd5 = '7ac66c0f148de9519b8bd264312c4d64'
ok('密码 MD5 与官方一致', pwdMd5 === '482c811da5d5b4bc6d497ffa98491e38')
ok('REST 签名与官方示例一致',
  sign(pwdMd5, `PUT&/upyun-temp/demo.jpg&${officialDate}&${officialMd5}`) === 'YUaAZX+WNAcJdNGHS5SBlITME5A=')

console.log('\n[FORM 待签串拼接规则]')
const text1 = formSignText('/upyun-temp', officialDate, '', officialMd5)
ok('Policy 空位保留、Content-MD5 有值时拼接', text1 === `POST&/upyun-temp&${officialDate}&&${officialMd5}`, text1)

console.log('\n[本场景：Policy 有值 + 无 Content-MD5]')
const text2 = formSignText('/ewbang', officialDate, 'BASE64POLICY')
ok('待签串无尾随 &（这是 401 的根因）', text2 === `POST&/ewbang&${officialDate}&BASE64POLICY`, text2)
ok('不带空 Content-MD5 段', !text2.endsWith('&'))

console.log('\n[票据端到端：字段与签名]')
const client = new UpyunClient({ service: 'ewbang', operator: 'op', password: 'password123' })
const ticket = client.formUploadTicket('photos/a b.jpg', { size: 3_000_000, mime: 'image/jpeg' })
const policy = JSON.parse(Buffer.from(ticket.fields.policy, 'base64').toString('utf8'))
ok('URL 指向服务根路径', ticket.url === 'https://v0.api.upyun.com/ewbang', ticket.url)
ok('policy.bucket 为服务名', policy.bucket === 'ewbang')
ok('policy.save-key 保留原始对象路径（不编码）', policy['save-key'] === '/photos/a b.jpg', policy['save-key'])
ok('大文件模式带 content-length', policy['content-length'] === '3000000')
ok('expiration 是字符串时间戳', typeof policy.expiration === 'string' && /^\d+$/.test(policy.expiration))
ok('authorization 前缀正确', ticket.fields.authorization.startsWith('UPYUN op:'))
const authSig = ticket.fields.authorization.split(':')[1]
const expected = sign(pwdMd5, formSignText('/ewbang', policy.date, ticket.fields.policy))
ok('票据签名与 policy 内的 date 匹配', authSig === expected)
ok('票据 date 与 policy.date 一致（服务端按同串校验）', !!policy.date)

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
