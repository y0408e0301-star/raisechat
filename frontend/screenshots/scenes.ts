// サンプルのアバターと添付の画像。写真の代わりに SVG で描き、ブラウザで PNG にする（readme.spec.ts）。
// 外部の画像を使わないので、権利を気にせずに README に載せられる

const svg = (body: string, w: number, h: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${body}</svg>`

const FONT = `font-family="'Yu Gothic UI','Meiryo',sans-serif"`

// アバター（丸く切り抜かれるので、正方形の中に頭文字を描く）
export const avatar = (background: string, letter: string) => svg(`
  <rect width="400" height="400" fill="${background}"/>
  <text x="200" y="262" text-anchor="middle" font-size="190" font-weight="700" fill="#fff" ${FONT}>${letter}</text>`, 400, 400)

// ログイン画面のラフ（スマートフォンの枠の中に、入力欄とボタン）
export const loginDraft = svg(`
  <rect width="1200" height="800" fill="#f4f1ea"/>
  <g stroke="#3d405b" stroke-width="5" fill="none" stroke-linecap="round">
    <rect x="430" y="60" width="340" height="680" rx="44" fill="#fff"/>
    <circle cx="600" cy="230" r="54"/>
    <rect x="480" y="340" width="240" height="52" rx="12"/>
    <rect x="480" y="420" width="240" height="52" rx="12"/>
  </g>
  <rect x="480" y="510" width="240" height="56" rx="28" fill="#e07a5f"/>
  <text x="600" y="547" text-anchor="middle" font-size="26" fill="#fff" ${FONT}>ログイン</text>
  <g fill="#3d405b" ${FONT} font-size="30">
    <text x="140" y="250">ロゴ</text><text x="140" y="380">ID</text><text x="140" y="460">パスワード</text>
  </g>
  <g stroke="#81b29a" stroke-width="4" stroke-dasharray="10 8">
    <path d="M230 240 H520"/><path d="M190 370 H470"/><path d="M310 450 H470"/>
  </g>`, 1200, 800)

// ロゴの案（A は丸い吹き出し、B は四角い吹き出し）
const logo = (background: string, bubble: string, round: boolean) => svg(`
  <rect width="1200" height="800" fill="${background}"/>
  ${round
    ? `<path d="M600 210 a190 160 0 1 1 -110 290 l-90 60 30 -100 a190 160 0 0 1 170 -250 z" fill="${bubble}"/>`
    : `<path d="M420 220 h360 a40 40 0 0 1 40 40 v220 a40 40 0 0 1 -40 40 h-250 l-90 70 v-70 h-20 a40 40 0 0 1 -40 -40 v-220 a40 40 0 0 1 40 -40 z" fill="${bubble}"/>`}
  <g fill="${background}"><circle cx="520" cy="370" r="22"/><circle cx="600" cy="370" r="22"/><circle cx="680" cy="370" r="22"/></g>
  <text x="600" y="700" text-anchor="middle" font-size="64" font-weight="700" fill="${bubble}" ${FONT}>RaiseChat</text>`, 1200, 800)

export const logoA = logo('#264653', '#e9c46a', true)
export const logoB = logo('#fefae0', '#e76f51', false)
