import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, request, test } from '@playwright/test'
import type { APIRequestContext, Browser, BrowserContextOptions, Page } from '@playwright/test'
import { avatar, loginDraft, logoA, logoB } from './scenes.ts'

// README のスクリーンショットと操作の動画（docs/images/）を、毎回同じサンプルのデータで撮る（npm run screenshots）。
// 1. 前回のサンプルのユーザー（ID が「demo_」で始まる）のワークスペースとアバターを S3 と DB から消し、ユーザーを消す
// 2. ユーザー・ワークスペース・チャンネル・メッセージ（画像の添付つき）・スレッド・リアクションを API で作り、時刻を DB でずらす
// 3. 画面を開いて撮る。最後に操作を録画し、ffmpeg で GIF（README）と MP4 にする

const BASE = 'http://localhost:5173'
const PASSWORD = 'demo-pass1'
// S3 の開発用バケット（e2e/cleanup.ts と同じく、環境変数 S3_BUCKET で変えられる）
const BUCKET = process.env.S3_BUCKET ?? 'rc-files-dev-467112307516'
const ROOT = new URL('../..', import.meta.url)
const OUT = new URL('../../docs/images/', import.meta.url)

type Demo = { username: string, displayName: string, color: string, letter: string, status?: [string, string] }
const aoi: Demo = { username: 'demo_aoi', displayName: '青井 あおい', color: '#e07a5f', letter: 'あ', status: ['🎨', 'ロゴを作っています'] }
const ren: Demo = { username: 'demo_ren', displayName: '蓮見 れん', color: '#3d405b', letter: 'れ', status: ['🏠', '在宅'] }
const mio: Demo = { username: 'demo_mio', displayName: '美緒 みお', color: '#81b29a', letter: 'み' }
const kai: Demo = { username: 'demo_kai', displayName: '海斗 かいと', color: '#457b9d', letter: 'か' }
const DEMOS = [aoi, ren, mio, kai]

type Api = Awaited<ReturnType<typeof as>>
type Workspace = { id: number, generalConversationId: number }
type Conversation = { id: number }
type Message = { id: number }

// SQL を開発用の DB で実行し、結果の行を返す（e2e/cleanup.ts と同じつなぎ方）
function sql(...statements: string[]): string[] {
  return execFileSync('docker', [
    'compose', 'exec', '-T', 'db', 'psql', '-U', 'raisechat', '-d', 'raisechat', '-v', 'ON_ERROR_STOP=1', '-q', '-t', '-A',
    ...statements.flatMap((s) => ['-c', s]),
  ], { cwd: ROOT, encoding: 'utf8' }).split('\n').map((l) => l.trim()).filter(Boolean)
}

// LIKE だと「_」が 1 文字の記号になるので、先頭の 5 文字で比べる
const DEMO_USERS = "SELECT id FROM users WHERE left(username, 5) = 'demo_'"

// 前回のサンプルを消す。ワークスペースを消すと、会話・メッセージ・添付・リアクションは ON DELETE CASCADE で一緒に消える
const s3 = (...args: string[]) => execFileSync('aws', ['s3', ...args, '--only-show-errors'], { stdio: 'inherit' })

function removeDemos(): void {
  for (const id of sql(`SELECT id FROM workspaces WHERE owner_id IN (${DEMO_USERS})`)) {
    s3('rm', `s3://${BUCKET}/workspaces/${id}/`, '--recursive')
  }
  for (const key of sql(`SELECT avatar_key FROM users WHERE id IN (${DEMO_USERS}) AND avatar_key IS NOT NULL`)) {
    s3('rm', `s3://${BUCKET}/${key}`)
  }
  sql(
    `DELETE FROM workspaces WHERE owner_id IN (${DEMO_USERS})`,
    `DELETE FROM refresh_tokens WHERE user_id IN (${DEMO_USERS})`,
    `DELETE FROM users WHERE id IN (${DEMO_USERS})`,
  )
}

// そのユーザーを登録し、ログインした API の窓口を返す。GET 以外には CSRF のヘッダーを付ける
async function as(user: Demo) {
  const ctx: APIRequestContext = await request.newContext({ baseURL: BASE })
  // XSRF-TOKEN の Cookie は API の応答で届く。ログインの前でも、GET の応答で受け取れる（機能定義書 3.2）
  const xsrf = async () => {
    const token = (await ctx.storageState()).cookies.find((c) => c.name === 'XSRF-TOKEN')
    if (!token) throw new Error('XSRF-TOKEN の Cookie がありません')
    return { 'X-XSRF-TOKEN': decodeURIComponent(token.value) }
  }
  await ctx.get('/api/auth/username-availability?username=x')
  const res = await ctx.post('/api/auth/signup',
    { data: { username: user.username, displayName: user.displayName, password: PASSWORD }, headers: await xsrf() })
  expect(res.ok(), `${user.username} の登録 → ${res.status()} ${await res.text()}`).toBe(true)
  // ログインすると CSRF のトークンが入れ替わるので、受け取り直す
  await ctx.get('/api/auth/me')
  const headers = await xsrf()
  const call = async <T>(method: string, url: string, options: object = {}): Promise<T> => {
    const r = await ctx.fetch(url, { method, headers, ...options })
    expect(r.ok(), `${user.username} ${method} ${url} → ${r.status()} ${await r.text()}`).toBe(true)
    return (r.status() === 204 ? undefined : await r.json()) as T
  }
  const post = (conversationId: number, body: string, attachmentIds: number[] = []) =>
    call<Message>('POST', `/api/conversations/${conversationId}/messages`, { data: { body, clientId: crypto.randomUUID(), attachmentIds } })
  const reply = (parentId: number, body: string) =>
    call<Message>('POST', `/api/messages/${parentId}/replies`, { data: { body, clientId: crypto.randomUUID() } })
  const react = (messageId: number, emoji: string) => call('PUT', `/api/messages/${messageId}/reactions/${encodeURIComponent(emoji)}`)
  // 画像を添付する。受け付け → S3 へ署名付き URL で PUT → complete の順（FN-09 3.1）
  const attach = async (conversationId: number, file: { name: string, buffer: Buffer }) => {
    const ticket = await call<{ uploadId: number, putUrl: string, headers: Record<string, string> }>('POST',
      `/api/conversations/${conversationId}/uploads`, { data: { fileName: file.name, contentType: 'image/png', size: file.buffer.length } })
    const put = await fetch(ticket.putUrl, { method: 'PUT', headers: ticket.headers, body: new Uint8Array(file.buffer) })
    expect(put.ok, `S3 への PUT → ${put.status}`).toBe(true)
    await call('POST', `/api/uploads/${ticket.uploadId}/complete`)
    return ticket.uploadId
  }
  return { ctx, call, post, reply, react, attach }
}

// SVG をブラウザで PNG にする
async function png(browser: Browser, svg: string, name: string, width = 1200, height = 800) {
  const page = await browser.newPage({ viewport: { width, height } })
  await page.setContent(`<body style="margin:0">${svg}</body>`)
  const buffer = await page.screenshot({ type: 'png' })
  await page.close()
  return { name, buffer }
}

// メッセージの時刻を、今より minutesAgo 分前にする SQL
const at = (id: number, minutesAgo: number) =>
  `UPDATE messages SET created_at = now() - interval '${minutesAgo} minutes' WHERE id = ${id};`

type Seed = { workspace: Workspace, design: number, draft: number, apis: Api[] }

async function seed(browser: Browser): Promise<Seed> {
  const [a, r, m, k] = await Promise.all(DEMOS.map(as))
  for (const [i, user] of DEMOS.entries()) {
    const api = [a, r, m, k][i]
    const icon = await png(browser, avatar(user.color, user.letter), `${user.username}.png`, 400, 400)
    await api.call('PUT', '/api/me/avatar', { multipart: { file: { name: icon.name, mimeType: 'image/png', buffer: icon.buffer } } })
    if (user.status) {
      await api.call('PATCH', '/api/me/profile', { data: { displayName: user.displayName, statusEmoji: user.status[0],
        statusText: user.status[1], statusExpiresAt: null } })
    }
  }

  // あおいがワークスペースを作り、招待リンクでほかの 3 人が入る
  const workspace = await a.call<Workspace>('POST', '/api/workspaces', { data: { name: '週末アプリ開発部' } })
  const { url } = await a.call<{ url: string }>('POST', `/api/workspaces/${workspace.id}/invites`)
  const token = url.split('/invite/')[1]
  for (const api of [r, m, k]) await api.call('POST', `/api/invites/${token}/accept`)

  const channel = async (owner: Api, name: string, description: string, visibility = 'PUBLIC', members: Api[] = [r, m, k]) => {
    const c = await owner.call<Conversation>('POST', `/api/workspaces/${workspace.id}/channels`, { data: { name, description, visibility } })
    for (const api of members.filter((x) => x !== owner)) await api.call('POST', `/api/conversations/${c.id}/join`)
    return c.id
  }
  const design = await channel(a, 'design', '画面とロゴのデザインを相談する')
  const release = await channel(r, 'release', 'リリースの準備', 'PUBLIC', [a, m, k])
  await channel(k, 'random', '雑談', 'PUBLIC', [a, r, m])
  const general = workspace.generalConversationId

  // general
  await a.post(general, '週末アプリ開発部へようこそ！ 雑談は #random、デザインの相談は #design へどうぞ。')
  await r.post(general, 'よろしくお願いします！')

  // design（古い順に作る。時刻はあとで DB でずらす）
  const draft = await m.post(design, 'おはようございます！ ログイン画面のラフを置きました。',
    [await m.attach(design, await png(browser, loginDraft, 'login-draft.png'))])
  await r.reply(draft.id, 'ボタンの色、もう少し濃くてもいいかも')
  await a.reply(draft.id, '了解です。2 案作ってみます')
  await m.reply(draft.id, 'ありがとう！ 夕方に見ます')
  const todo = await r.post(design, '**今週やること**\n- ログイン画面の仕上げ\n- アイコンの差し替え\n- `v0.3` のリリース準備')
  const logos = await a.post(design, 'ロゴを 2 案作りました。どちらがいいですか？', [
    await a.attach(design, await png(browser, logoA, 'logo-a.png')),
    await a.attach(design, await png(browser, logoB, 'logo-b.png')),
  ])
  const vote = await k.post(design, `@${aoi.username} B 案に 1 票です！ 色が明るくて好き`)
  const json = await m.post(design, 'API の返事はこの形にします\n```json\n{ "id": 42, "name": "design" }\n```')

  for (const [api, id, emoji] of [[a, draft, '👀'], [k, draft, '👀'], [r, draft, '🙌'], [m, todo, '✅'], [k, todo, '✅'],
    [r, logos, '👍'], [m, logos, '👍'], [k, logos, '🎉'], [a, vote, '🙏'], [r, json, '👌']] as const) {
    await api.react(id.id, emoji)
  }

  // release と DM は、あおいが読んでいないものとして残す（サイドバーの未読の件数）
  await r.post(release, '金曜の夜に v0.3 を出す予定です')
  await k.post(release, 'リリースノートを書いておきます')
  const dm = await m.call<Conversation>('POST', `/api/workspaces/${workspace.id}/dms`, { data: { username: aoi.username } })
  await m.post(dm.id, 'ロゴ、どちらもかわいい！ あとで少し話せますか？')

  // メッセージの時刻を、それらしい間隔にずらす
  sql(at(draft.id, 190) + at(todo.id, 150) + at(logos.id, 95) + at(vote.id, 60) + at(json.id, 25) +
    `UPDATE messages SET created_at = now() - interval '180 minutes' + (id - ${draft.id}) * interval '4 minutes' WHERE parent_id = ${draft.id};` +
    `UPDATE messages SET last_reply_at = (SELECT max(created_at) FROM messages WHERE parent_id = ${draft.id}) WHERE id = ${draft.id};` +
    // あおいは general と design を読み終えている（開くと「新着」の線ではなく、いちばん下を出す）
    `UPDATE conversation_members cm SET last_read_message_id = (SELECT max(id) FROM messages WHERE conversation_id = cm.conversation_id)
      WHERE conversation_id IN (${general}, ${design}) AND user_id = (SELECT id FROM users WHERE username = '${aoi.username}');`)

  return { workspace, design, draft: draft.id, apis: [a, r, m, k] }
}

const contextOptions = (mobile: boolean): BrowserContextOptions => ({
  baseURL: BASE, locale: 'ja-JP', timezoneId: 'Asia/Tokyo',
  viewport: mobile ? { width: 375, height: 812 } : { width: 1280, height: 800 },
  isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 2 : 1,
})

// あおいでログインした Cookie（録画の前に済ませておく）
async function loginState(browser: Browser) {
  const context = await browser.newContext(contextOptions(false))
  const page = await context.newPage()
  await page.goto('/login')
  await page.getByLabel('ユーザー ID').fill(aoi.username)
  await page.getByLabel('パスワード').fill(PASSWORD)
  await page.getByRole('button', { name: 'ログイン' }).click()
  await expect(page.getByRole('heading', { name: 'ワークスペース', exact: true })).toBeVisible()
  const state = await context.storageState()
  await context.close()
  return state
}

// 画面に見えている画像の読み込みが終わるまで待つ（署名付き URL で S3 から読む）
async function imagesLoaded(page: Page): Promise<void> {
  await page.waitForFunction(() => [...document.images]
    .filter((img) => img.getBoundingClientRect().top < innerHeight)
    .every((img) => img.complete && img.naturalWidth > 0), undefined, { timeout: 30_000 })
  await page.waitForTimeout(500)
}

const shot = (page: Page, name: string) => page.screenshot({ path: fileURLToPath(new URL(name, OUT)) })
const message = (page: Page | ReturnType<Page['getByRole']>, who: Demo, text: string) =>
  page.getByRole('article', { name: `${who.displayName}のメッセージ` }).filter({ hasText: text })

// 録画した WebM を、README の GIF（幅 800px・8 コマ/秒）とポートフォリオのサイト用の MP4 にする。始めの白い画面は切る
function convert(webm: string, skipSeconds: number): void {
  const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-ss', skipSeconds.toFixed(2), '-i', webm, ...args])
  ffmpeg('-vf', 'fps=8,scale=800:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5',
    fileURLToPath(new URL('demo.gif', OUT)))
  ffmpeg('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '28', '-movflags', '+faststart', '-an', fileURLToPath(new URL('demo.mp4', OUT)))
}

test('README のスクリーンショットと動画', async ({ browser }) => {
  removeDemos()
  const { workspace, design, apis } = await seed(browser)
  const [, ren_, , kai_] = apis
  const state = await loginState(browser)
  const channelUrl = `/w/${workspace.id}/c/${design}`

  // パソコン：チャンネル、スレッド
  const pc = await (await browser.newContext({ ...contextOptions(false), storageState: state })).newPage()
  await pc.goto(channelUrl)
  await expect(message(pc, mio, 'API の返事')).toBeVisible()
  await imagesLoaded(pc)
  await shot(pc, 'channel.png')

  await message(pc, mio, 'ログイン画面のラフ').getByRole('button', { name: /3 件の返信/ }).click()
  await expect(pc.getByRole('complementary', { name: 'スレッド' }).getByRole('article')).toHaveCount(4)
  // メッセージに重ねたときに出る操作のボタンを消す
  await pc.mouse.move(1279, 799)
  await imagesLoaded(pc)
  await shot(pc, 'thread.png')
  await pc.context().close()

  // スマートフォン
  const mobile = await (await browser.newContext({ ...contextOptions(true), storageState: state })).newPage()
  await mobile.goto(channelUrl)
  await expect(message(mobile, mio, 'API の返事')).toBeVisible()
  await imagesLoaded(mobile)
  await shot(mobile, 'channel-mobile.png')
  await mobile.context().close()

  // 操作の動画：ワークスペースを開く → #design でメンションを付けて送る → 相手の返事がリアルタイムに届く →
  // リアクション → スレッドで返信 → 届いた DM を開く
  const dir = mkdtempSync(join(tmpdir(), 'rc-video-'))
  const video = await browser.newContext({ ...contextOptions(false), storageState: state,
    recordVideo: { dir, size: { width: 1280, height: 800 }, showActions: { duration: 600, style: { title: 'display: none' } } } })
  const started = Date.now()
  const page = await video.newPage()
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'ワークスペース', exact: true })).toBeVisible()
  const ready = Date.now()
  await page.waitForTimeout(800)
  await page.getByRole('link', { name: /週末アプリ開発部/ }).click()
  const nav = page.getByRole('navigation', { name: '会話' })
  await nav.getByRole('link', { name: /design/ }).click()
  await expect(message(page, mio, 'API の返事')).toBeVisible()
  await imagesLoaded(page)
  await page.waitForTimeout(1000)

  const input = page.getByPlaceholder(/ へのメッセージ$/)
  await input.click()
  await input.pressSequentially('@kai', { delay: 120 })
  await page.getByRole('listbox', { name: 'メンションの候補' }).getByRole('option', { name: new RegExp(kai.displayName) }).click()
  await input.pressSequentially('ありがとう！ B 案で進めます 🎨', { delay: 90 })
  await page.waitForTimeout(400)
  await input.press('Enter')
  await expect(message(page, aoi, 'B 案で進めます')).toBeVisible()
  await page.waitForTimeout(1200)
  await kai_.post(design, 'やった！ 完成を楽しみにしています 🙌')
  await expect(message(page, kai, '完成を楽しみに')).toBeVisible()
  await page.waitForTimeout(1200)

  const kaiMessage = message(page, kai, '完成を楽しみに')
  await kaiMessage.hover()
  await kaiMessage.getByRole('button', { name: 'リアクション', exact: true }).click()
  await page.locator('emoji-picker').getByRole('menuitem').first().click()
  await expect(kaiMessage.getByRole('list', { name: 'リアクション' })).toBeVisible()
  await page.waitForTimeout(1000)

  await kaiMessage.hover()
  await kaiMessage.getByRole('button', { name: 'スレッドで返信', exact: true }).click()
  const thread = page.getByRole('complementary', { name: 'スレッド' })
  const replyInput = thread.getByPlaceholder('返信する…')
  await replyInput.pressSequentially('金曜までに仕上げます！', { delay: 90 })
  await replyInput.press('Enter')
  await expect(message(thread, aoi, '金曜までに')).toBeVisible()
  await page.waitForTimeout(1200)
  await ren_.reply((await kai_.call<{ items: { id: number, body: string }[] }>('GET', `/api/conversations/${design}/messages`))
    .items.find((x) => x.body.startsWith('やった'))!.id, '手伝えることがあれば言ってください')
  await expect(message(thread, ren, '手伝えること')).toBeVisible()
  await page.waitForTimeout(1200)

  await nav.getByRole('link', { name: new RegExp(mio.displayName) }).click()
  await expect(message(page, mio, 'あとで少し話せますか')).toBeVisible()
  await page.waitForTimeout(600)
  await input.pressSequentially('はい、15 時からどうですか？', { delay: 90 })
  await input.press('Enter')
  await expect(message(page, aoi, '15 時から')).toBeVisible()
  await page.waitForTimeout(1500)

  const webm = await page.video()!.path()
  await video.close()
  convert(webm, (ready - started) / 1000)
  rmSync(dir, { recursive: true, force: true })

  await Promise.all(apis.map((api) => api.ctx.dispose()))
})
