/* worker/index.js 검증 — 로컬에서 실제 Worker fetch 핸들러를 돌려 본다.
 *
 * 사용법:
 *     node scripts/verify_worker_seo.mjs
 *
 * 브라우저·wrangler 없이도 확인할 수 있게, 자산 바인딩(env.ASSETS)만 진짜
 * webapp/index.html 을 돌려주는 가짜로 바꿔 끼우고 요청을 던진다. 확인하는 것:
 *   - "/" 는 index.html 그대로 (회귀 없음)
 *   - /find·/custom·/exam·/privacy 의 canonical·og:url 이 자기 경로
 *   - 문항 URL의 제목·설명·canonical·og:image·twitter:image
 *   - app.js 가 만드는 %2F 인코딩형 URL, 후행 슬래시도 같은 문항으로
 *   - 모르는 경로(/q/does-not-exist, /wrong)는 SPA 폴백 그대로
 *   - 없는 파일(*.png)은 404
 *   - HTML 속성 이스케이프, 본문(body) 무손상, canonical 태그 중복 없음
 *   - worker/seo-meta.js 가 webapp/data.js·sitemap.xml 과 어긋나지 않는지
 *   - 문항 782개 전수: canonical·제목·og:image 가 데이터와 일치
 *
 * 종료 코드 0 = 전부 통과, 1 = 실패.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import worker from "../worker/index.js";
import SEO from "../worker/seo-meta.js";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const ORIGIN = "https://selecq.com";
const INDEX_HTML = readFileSync(ROOT + "webapp/index.html", "utf8");

let pass = 0;
const failures = [];

function ok(cond, label, detail) {
  if (cond) {
    pass++;
  } else {
    failures.push(detail ? `${label} — ${detail}` : label);
  }
}

function eq(actual, expected, label) {
  ok(actual === expected, label, `기대 ${JSON.stringify(expected)}, 실제 ${JSON.stringify(actual)}`);
}

function has(haystack, needle, label) {
  ok(haystack.includes(needle), label, `"${needle}" 없음`);
}

function lacks(haystack, needle, label) {
  ok(!haystack.includes(needle), label, `"${needle}" 가 남아 있음`);
}

/* ---------- 자산 바인딩 대역 ---------- */
const assetCalls = [];
const env = {
  ASSETS: {
    async fetch(request) {
      const u = new URL(request.url);
      assetCalls.push(u.pathname);
      if (u.pathname !== "/index.html") {
        throw new Error("예상치 못한 자산 요청: " + u.pathname);
      }
      return new Response(INDEX_HTML, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "public, max-age=0, must-revalidate",
          etag: '"stale-etag"',
          "last-modified": "Wed, 01 Jan 2025 00:00:00 GMT",
          "content-encoding": "br",
        },
      });
    },
  },
};

async function get(path, init) {
  const res = await worker.fetch(new Request(ORIGIN + path, init), env);
  const body = await res.text();
  return { res, body, status: res.status };
}

function metaContent(html, attr, key) {
  const m = html.match(new RegExp(`<meta\\s+${attr}="${key.replace(/[:.]/g, "\\$&")}"\\s+content="([^"]*)"`));
  return m ? m[1] : null;
}

function titleOf(html) {
  const m = html.match(/<title>([\s\S]*?)<\/title>/);
  return m ? m[1] : null;
}

function canonicalOf(html) {
  const m = html.match(/<link\s+rel="canonical"\s+href="([^"]*)"/);
  return m ? m[1] : null;
}

const bodyOf = (html) => html.slice(html.indexOf("</head>"));

/* ---------- 1. 기본 라우트 ---------- */
const home = await get("/");
eq(home.status, 200, "GET / → 200");
has(home.body, "<title>SelecQ(셀렉큐)", "GET / 제목은 index.html 기본값");
eq(canonicalOf(home.body), ORIGIN + "/", "GET / canonical 은 루트");
eq(home.res.headers.get("etag"), '"stale-etag"', "GET / 는 원본 응답 그대로(etag 유지)");
ok(home.body === INDEX_HTML, "GET / 본문은 index.html 과 완전히 동일");

const routes = [
  ["/find", "기출 문제 찾기"],
  ["/custom", "나만의 모의고사"],
  ["/exam", "회차별 실전 모의고사"],
  ["/privacy", "개인정보처리방침"],
];
for (const [path, label] of routes) {
  const r = await get(path);
  eq(r.status, 200, `GET ${path} → 200`);
  eq(canonicalOf(r.body), ORIGIN + path, `GET ${path} canonical`);
  eq(metaContent(r.body, "property", "og:url"), ORIGIN + path, `GET ${path} og:url`);
  has(titleOf(r.body), label, `GET ${path} 제목에 "${label}"`);
  const desc = metaContent(r.body, "name", "description");
  ok(!!desc && desc.length > 30, `GET ${path} 설명 채움`, desc);
  eq(metaContent(r.body, "name", "twitter:title"), metaContent(r.body, "property", "og:title"), `GET ${path} twitter:title = og:title`);
  eq(r.body.match(/rel="canonical"/g).length, 1, `GET ${path} canonical 태그 1개`);
  ok(bodyOf(r.body) === bodyOf(INDEX_HTML), `GET ${path} 본문 무손상`);
  ok(!r.res.headers.get("etag"), `GET ${path} etag 제거(본문이 바뀌었으므로)`);
  eq(r.res.headers.get("content-encoding"), null, `GET ${path} 원본 content-encoding 제거`);
  eq(r.res.headers.get("content-type"), "text/html; charset=utf-8", `GET ${path} content-type`);
}

// sitemap.xml 의 정적 라우트는 전부 처리되어야 한다(새 라우트가 늘면 여기서 걸린다).
for (const route of SEO.routes) {
  const r = await get(route);
  eq(r.status, 200, `sitemap 라우트 ${route} → 200`);
  eq(canonicalOf(r.body), ORIGIN + route, `sitemap 라우트 ${route} canonical`);
}

/* ---------- 2. 문항 라우트 ---------- */
// 대표 문항 2개 + 인코딩·후행 슬래시 변형
const sampleKeys = ["2022_csat/calculus/q23", "2024_mock09/geometry/q24"];
for (const key of sampleKeys) {
  const r = await get("/q/" + key);
  eq(r.status, 200, `GET /q/${key} → 200`);
  const [exam, subject, qn] = key.split("/");
  const qno = Number(qn.slice(1));
  const [unitCode, typeCode, points, , img, imgW, imgH] = SEO.questions[key];
  eq(canonicalOf(r.body), `${ORIGIN}/q/${key}`, `/q/${key} canonical`);
  eq(metaContent(r.body, "property", "og:url"), `${ORIGIN}/q/${key}`, `/q/${key} og:url`);
  has(titleOf(r.body), `${SEO.exams[exam]} 수학 ${SEO.subjects[subject]} ${qno}번`, `/q/${key} 제목`);
  has(titleOf(r.body), "SelecQ", `/q/${key} 제목 브랜드`);
  const desc = metaContent(r.body, "name", "description") || "";
  has(desc, `${points}점`, `/q/${key} 설명 배점`);
  has(desc, SEO.units[unitCode][0], `/q/${key} 설명 단원`);
  has(desc, SEO.types[typeCode], `/q/${key} 설명 유형`);
  eq(metaContent(r.body, "property", "og:image"), `${ORIGIN}/${img}`, `/q/${key} og:image`);
  eq(metaContent(r.body, "name", "twitter:image"), `${ORIGIN}/${img}`, `/q/${key} twitter:image`);
  eq(metaContent(r.body, "property", "og:image:width"), String(imgW), `/q/${key} og:image:width`);
  eq(metaContent(r.body, "property", "og:image:height"), String(imgH), `/q/${key} og:image:height`);
  has(metaContent(r.body, "property", "og:image:alt") || "", `${qno}번`, `/q/${key} og:image:alt`);
  ok(titleOf(r.body).length <= 80, `/q/${key} 제목 길이 80자 이하`, titleOf(r.body));
  eq(r.body.match(/rel="canonical"/g).length, 1, `/q/${key} canonical 태그 1개`);
  ok(bodyOf(r.body) === bodyOf(INDEX_HTML), `/q/${key} 본문 무손상`);
  has(r.body, '<base href="/">', `/q/${key} base 태그 유지`);
}

// app.js 가 실제로 만드는 형태: encodeURIComponent(key) → %2F
const encoded = await get("/q/" + encodeURIComponent("2022_csat/common/q01"));
eq(encoded.status, 200, "GET /q/%2F 인코딩형 → 200");
eq(canonicalOf(encoded.body), `${ORIGIN}/q/2022_csat/common/q01`, "%2F 인코딩형 canonical");
has(titleOf(encoded.body), "2022학년도 수능 수학 공통 1번", "%2F 인코딩형 제목");

const trailing = await get("/q/2023_mock06/common/q08/");
eq(canonicalOf(trailing.body), `${ORIGIN}/q/2023_mock06/common/q08`, "후행 슬래시 canonical 정규화");
has(titleOf(trailing.body), "2023학년도 6월 모의평가 수학 공통 8번", "후행 슬래시 제목");

/* ---------- 3. 폴백·404 ---------- */
for (const path of ["/q/does-not-exist", "/wrong", "/stats", "/account", "/q/2022_csat/common/q99"]) {
  const r = await get(path);
  eq(r.status, 200, `폴백 ${path} → 200`);
  eq(titleOf(r.body), titleOf(INDEX_HTML), `폴백 ${path} 제목은 기본값`);
  eq(canonicalOf(r.body), ORIGIN + "/", `폴백 ${path} canonical 은 그대로`);
}

for (const path of ["/q/2022_csat/common/q01.png", "/missing.png", "/styles.css.map"]) {
  const r = await get(path);
  eq(r.status, 404, `없는 파일 ${path} → 404`);
  eq(r.body, "Not Found\n", `없는 파일 ${path} 본문`);
  eq(r.res.headers.get("content-type"), "text/plain; charset=utf-8", `없는 파일 ${path} content-type`);
}

/* ---------- 4. 이스케이프 ---------- */
{
  const evilType = '"><script>alert("x")</script>&\'';
  SEO.types.__evil_type = evilType;
  SEO.exams.__evil_exam = "2022<학년도> & \"수능\"";
  SEO.units.__evil_unit = ['단원<"&>', "수학'Ⅰ"];
  SEO.questions["2022_csat/__evil/q01"] = ["__evil_unit", "__evil_type", 3, "상", "q/2022_csat_common_q01.png", 753, 187];
  const r = await get("/q/2022_csat/__evil/q01");
  eq(r.status, 200, "이스케이프용 가짜 문항 → 200");
  lacks(r.body, "<script>alert", "제목 속 <script> 는 이스케이프됨");
  lacks(r.body, "<학년도>", "제목 속 꺾쇠가 그대로 나가지 않음");
  has(r.body, "&lt;script&gt;", "꺾쇠는 &lt;&gt; 로 이스케이프");
  has(r.body, "&amp;", "앰퍼샌드는 &amp; 로 이스케이프");
  has(r.body, "&quot;", "큰따옴표는 &quot; 로 이스케이프");
  has(r.body, "&#39;", "작은따옴표는 &#39; 로 이스케이프");
  // head 안의 모든 속성값이 큰따옴표로 온전히 닫혀 있는지: 값 안에 날 따옴표가 없어야 한다
  const head = r.body.slice(0, r.body.indexOf("</head>"));
  const attrs = head.match(/content="[^"]*"/g) || [];
  ok(attrs.length > 5, "가짜 문항 head 에 content 속성 다수", String(attrs.length));
  delete SEO.questions["2022_csat/__evil/q01"];
  delete SEO.types.__evil_type;
  delete SEO.exams.__evil_exam;
  delete SEO.units.__evil_unit;
}

/* ---------- 5. 데이터 ↔ seo-meta 드리프트 ---------- */
{
  const ctx = { window: {} };
  vm.runInNewContext(readFileSync(ROOT + "webapp/data.js", "utf8"), ctx);
  const data = ctx.window.APP_DATA;

  eq(SEO.count, data.questions.length, "seo-meta count = data.js 문항 수");
  eq(Object.keys(SEO.questions).length, data.questions.length, "seo-meta 문항 수");
  for (const q of data.questions) {
    const meta = SEO.questions[q.key];
    if (!meta) {
      failures.push(`seo-meta 에 문항 없음: ${q.key}`);
      continue;
    }
    const [unitCode, typeCode, points, difficulty, img] = meta;
    ok(unitCode === q.unit && typeCode === q.type && points === q.points, `seo-meta 필드 ${q.key}`, JSON.stringify(meta));
    ok((difficulty || "") === (q.difficulty || ""), `seo-meta 난이도 ${q.key}`);
    ok(img === q.img, `seo-meta 이미지 ${q.key}`, img);
    ok(SEO.units[unitCode] && SEO.types[typeCode], `seo-meta 코드 해석 ${q.key}`);
    ok(SEO.exams[q.key.split("/")[0]] === q.examLabel, `seo-meta 시험명 ${q.key}`);
    // 이미지 실물 + 크기
    const png = readFileSync(ROOT + "webapp/" + img);
    const w = png.readUInt32BE(16);
    const h = png.readUInt32BE(20);
    ok(meta[5] === w && meta[6] === h, `이미지 크기 ${q.key}`, `${meta[5]}x${meta[6]} vs ${w}x${h}`);
  }
}

/* ---------- 6. 문항 전수 라우팅 ---------- */
{
  const keys = Object.keys(SEO.questions);
  let bad = 0;
  for (const key of keys) {
    const r = await get("/q/" + key);
    const qno = Number(key.split("/")[2].slice(1));
    const html = r.body;
    const good =
      r.status === 200 &&
      canonicalOf(html) === `${ORIGIN}/q/${key}` &&
      (metaContent(html, "property", "og:image") || "").endsWith("/" + SEO.questions[key][4]) &&
      (titleOf(html) || "").includes(`${qno}번`) &&
      (metaContent(html, "name", "description") || "").includes(`${SEO.questions[key][2]}점`);
    if (!good) {
      bad++;
      if (bad <= 3) failures.push(`전수 검사 실패: ${key}`);
    }
  }
  eq(bad, 0, `문항 ${keys.length}개 전수 라우팅`);
}

/* ---------- 결과 ---------- */
console.log(`\n검사 ${pass}건 통과, 실패 ${failures.length}건`);
if (failures.length) {
  console.log("\n실패 목록:");
  for (const f of failures.slice(0, 40)) console.log("  ✗", f);
  if (failures.length > 40) console.log(`  … 외 ${failures.length - 40}건`);
  process.exit(1);
}
console.log("✅ worker/index.js SEO 메타 검증 통과");
