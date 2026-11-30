/* SelecQ 라우팅 Worker
 *
 * 왜 필요한가:
 *   정적 자산만 쓰던 시절에는 not_found_handling: "single-page-application" 로
 *   없는 경로를 전부 index.html(200)로 넘겼다. 클린 URL(/q/…, /find)에는 맞지만,
 *   문제 이미지 같은 자산이 빠져도 200 + text/html 이 돌아와 서버는 "정상"이라
 *   답하고 사용자 화면에서만 이미지가 깨졌다. 상태코드 모니터링으로 잡히지 않는다.
 *
 * 무엇을 하는가:
 *   실제로 존재하는 자산은 이 Worker를 거치지 않고 자산 서버가 바로 응답한다
 *   (run_worker_first 미설정 = 기본값). 여기까지 온 요청은 "매칭되는 자산이 없다"는
 *   뜻이므로 둘로 나눈다.
 *     - 마지막 경로 세그먼트에 확장자가 있음 → 없는 파일 → 진짜 404
 *     - 확장자 없음 → 클린 URL 라우트 → index.html (기존 SPA 동작 유지)
 *
 * 문항별 SEO 메타 (2026-11 추가):
 *   index.html 은 한 장뿐이라 canonical·title·og:* 가 모두 사이트 루트(/) 기준이다.
 *   그대로 두면 크롤러는 /q/… 문항 782개를 전부 "/" 의 중복 문서로 보고, 카톡·SNS
 *   공유 미리보기도 모든 문항이 같은 제목·그림으로 나온다. 그래서 클린 URL 요청에는
 *   index.html 의 head 만 골라 고쳐 내려준다. 본문(body)은 손대지 않으므로 앱이 뜨면
 *   지금까지와 똑같이 동작한다.
 *     - /q/<exam>/<subject>/q<nn> 이 실제 문항이면 → 그 문항의 제목·설명·canonical·
 *       og:image(문항 이미지) 로 교체
 *     - sitemap.xml 의 정적 라우트(/find, /custom, /exam, /privacy) → 해당 경로의
 *       canonical·og:url 과 라우트에 맞는 제목·설명
 *     - 그 밖의 확장자 없는 경로(개인 화면 /wrong·/stats·/account, 없는 문항) →
 *       예전처럼 index.html 그대로 (SPA 폴백 유지)
 *
 *   메타데이터 원본은 webapp/data.js 이지만 430KB 를 통째로 번들하지 않는다.
 *   필요한 필드만 뽑은 worker/seo-meta.js(약 92KB, 생성물)를 쓴다.
 *   재생성: python scripts/build_seo_meta.py
 *
 * 주의: 문항 key(예: 2022_csat/common/q01)에는 점이 없어 자산으로 오인되지 않는다.
 *       key 규칙에 점을 넣게 되면 이 판정을 함께 고쳐야 한다.
 */

import SEO from "./seo-meta.js";

const HAS_EXT = /\.[a-z0-9]+$/i;

// 사이트 기본 제목 — "/" 와 개인 화면은 index.html 을 그대로 내보낸다.
const BRAND = "SelecQ";

/* 정적 라우트별 제목·설명. 사이트맵(SEO.routes)에 있는 경로는 여기 문구가 없어도
 * canonical·og:url 만은 채워 준다. 문구는 화면(app.js)에 실제로 있는 기능만 적는다. */
const ROUTE_COPY = {
  "/find": {
    headline: "수학 기출 문제 찾기 — 단원·유형·난이도별",
    description: (seo) =>
      `수능·모의평가 수학 기출 ${seo.count}문항을 과목·단원·유형·난이도로 골라 풀 수 있습니다. ` +
      "조건에 맞는 문항만 모아 나만의 모의고사로 이어갈 수 있습니다.",
  },
  "/custom": {
    headline: "나만의 모의고사 — 고른 문항만 실전처럼",
    description: () =>
      "원하는 문항을 직접 골라 담거나 난이도별 무작위 출제로 세트를 만들고, 원하는 타이머로 " +
      "실전처럼 풀 수 있습니다. 문제지 PDF로 내보낼 수도 있습니다.",
  },
  "/exam": {
    headline: "회차별 실전 모의고사 — 수능·6월·9월 모평",
    description: () =>
      "학년도와 시행 회차를 골라 공통 22문항 + 선택과목 8문항, 30문항을 100분 타이머로 실제 " +
      "시험처럼 풉니다. 문항별 소요 시간과 오답이 기록됩니다.",
  },
  "/privacy": {
    headline: "개인정보처리방침",
    description: () =>
      "셀렉큐(SelecQ)가 수집하는 개인정보와 보관 기간, 처리 위탁, 이용자의 권리를 안내합니다. " +
      "로그인하지 않으면 학습 기록은 브라우저에만 저장됩니다.",
  },
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const last = url.pathname.split("/").pop() || "";

    if (HAS_EXT.test(last)) {
      return new Response("Not Found\n", {
        status: 404,
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    const route = normalizePath(url.pathname);

    // "/" 는 index.html 이 이미 정확하다 — 손대지 않고 그대로 내보낸다.
    if (route === "/") return fetchIndex(env, url);

    const head = route.startsWith("/q/") ? questionHead(route.slice(3)) : routeHead(route);

    // 모르는 경로(개인 화면·없는 문항)는 예전과 동일하게 SPA 폴백.
    if (!head) return fetchIndex(env, url);

    const base = await fetchIndex(env, url);
    const html = await base.text();
    return htmlResponse(applyHead(html, head), base);
  },
};

/* ---------- 라우팅 ---------- */

/** 후행 슬래시·중복 슬래시를 없앤 경로. "/" 는 그대로 "/". */
function normalizePath(pathname) {
  let p = pathname.replace(/\/{2,}/g, "/");
  if (p.length > 1) p = p.replace(/\/+$/, "");
  return p;
}

/** 실제 문항이면 head 스펙, 아니면 null. */
function questionHead(rawKey) {
  let key;
  try {
    key = decodeURIComponent(rawKey);
  } catch {
    return null; // 깨진 % 인코딩 — 500 대신 SPA 폴백
  }
  key = key.replace(/\/+$/, "");

  const meta = SEO.questions[key];
  if (!meta) return null;

  const [unitCode, typeCode, points, difficulty, img, imgW, imgH] = meta;
  const parts = key.split("/");
  const examCode = parts[0];
  const subject = parts[1];
  const qno = Number(parts[2].replace(/^q/, ""));

  const examLabel = SEO.exams[examCode] || examCode;
  const subjectKo = SEO.subjects[subject] || subject;
  const unit = SEO.units[unitCode] || [];
  const unitName = unit[0] || "";
  const book = unit[1] || "";
  const typeName = SEO.types[typeCode] || "";

  // 제목이 너무 길어지지 않게: 유형명이 짧으면 유형, 길면 단원으로 요약
  const topic = typeName && typeName.length <= 20 ? typeName : unitName;
  const headline = `${examLabel} 수학 ${subjectKo} ${qno}번${topic ? " — " + topic : ""}`;

  const bits = [`${examLabel} 수학 ${subjectKo} ${qno}번(${points}점)`];
  if (unitName) bits.push(book ? `${book} ${unitName}` : unitName);
  if (typeName) bits.push(typeName);
  if (difficulty) bits.push(`난이도 ${difficulty}`);
  const description =
    bits.join(" · ") + ". 셀렉큐(SelecQ)에서 문제 이미지를 보고 태블릿에 직접 풀고 오답을 기록하세요.";

  const canonical = `${SEO.origin}/q/${key}`;
  return {
    title: `${headline} | ${BRAND}`,
    headline,
    description,
    canonical,
    image: img ? `${SEO.origin}/${img}` : "",
    imageAlt: `${examLabel} 수학 ${subjectKo} ${qno}번 문제`,
    imageW: imgW,
    imageH: imgH,
  };
}

/** sitemap.xml 의 정적 라우트면 head 스펙, 아니면 null. */
function routeHead(route) {
  const known = SEO.routes.includes(route);
  const copy = ROUTE_COPY[route];
  if (!known && !copy) return null;

  const headline = copy ? copy.headline : "";
  return {
    title: headline ? `${headline} | ${BRAND}` : "",
    headline,
    description: copy ? copy.description(SEO) : "",
    canonical: `${SEO.origin}${route}`,
    image: "",
  };
}

/* ---------- HTML head 교체 ---------- */

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function replaceOrInsert(html, re, tag) {
  if (re.test(html)) return html.replace(re, () => tag);
  return html.replace("</head>", `  ${tag}\n</head>`);
}

function setMeta(html, attr, key, content) {
  if (content === undefined || content === null || content === "") return html;
  const name = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`<meta\\s+${attr}="${name}"[^>]*>`);
  const tag = `<meta ${attr}="${key}" content="${escapeHtml(content)}">`;
  return replaceOrInsert(html, re, tag);
}

/** head 스펙을 index.html 에 적용한 새 HTML. 본문은 건드리지 않는다. */
function applyHead(html, head) {
  let out = html;
  if (head.title) {
    out = replaceOrInsert(out, /<title>[\s\S]*?<\/title>/, `<title>${escapeHtml(head.title)}</title>`);
  }
  if (head.description) {
    out = setMeta(out, "name", "description", head.description);
  }
  if (head.canonical) {
    out = replaceOrInsert(
      out,
      /<link\s+rel="canonical"[^>]*>/,
      `<link rel="canonical" href="${escapeHtml(head.canonical)}">`,
    );
    out = setMeta(out, "property", "og:url", head.canonical);
  }
  if (head.headline) {
    out = setMeta(out, "property", "og:title", head.headline);
    out = setMeta(out, "name", "twitter:title", head.headline);
  }
  if (head.description) {
    out = setMeta(out, "property", "og:description", head.description);
    out = setMeta(out, "name", "twitter:description", head.description);
  }
  if (head.image) {
    out = setMeta(out, "property", "og:image", head.image);
    out = setMeta(out, "name", "twitter:image", head.image);
    if (head.imageAlt) out = setMeta(out, "property", "og:image:alt", head.imageAlt);
    if (head.imageW) out = setMeta(out, "property", "og:image:width", String(head.imageW));
    if (head.imageH) out = setMeta(out, "property", "og:image:height", String(head.imageH));
  }
  return out;
}

/* ---------- 응답 ---------- */

function fetchIndex(env, url) {
  return env.ASSETS.fetch(new Request(new URL("/index.html", url.origin), { method: "GET" }));
}

/** 원본 index.html 응답의 캐시 정책은 그대로 두고, 내용이 바뀐 헤더만 지운다. */
function htmlResponse(body, base) {
  const headers = new Headers(base.headers);
  headers.delete("etag");
  headers.delete("last-modified");
  headers.delete("content-length");
  // 본문을 문자열로 받아 고쳤으므로 압축은 이미 풀린 상태다 — 원본의 인코딩 표기를 지운다.
  headers.delete("content-encoding");
  headers.set("content-type", "text/html; charset=utf-8");
  return new Response(body, { status: base.status, headers });
}
