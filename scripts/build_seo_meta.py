# -*- coding: utf-8 -*-
r"""worker/seo-meta.js 생성 — 문항별 SEO 메타데이터 맵 (Worker 번들용).

사용법:
    python scripts/build_seo_meta.py

왜 필요한가:
    worker/index.js 는 모든 클린 URL(/q/…, /find …)에 같은 webapp/index.html 을
    돌려준다. 그 파일의 canonical·title·og:* 는 사이트 루트(/) 기준이라, 크롤러는
    문항 페이지 782개를 전부 "/" 의 중복 문서로 본다. Worker 가 URL 에 맞게 head 를
    바꿔 주려면 "이 문항이 어떤 시험·과목·단원·유형·배점·이미지인지" 를 알아야 하는데,
    webapp/data.js(430KB)를 통째로 번들하면 낭비다. 그래서 필요한 필드만 뽑아
    훨씬 작은 맵을 만든다.

무엇을 뽑는가:
    - questions: key → [단원코드, 유형코드, 배점, 난이도, 이미지경로, 이미지폭, 이미지높이]
    - units / types: 코드 → 이름 (문항마다 문자열을 반복하지 않으려고 표로 분리)
    - exams: 시험코드 → 표시명 ("2022_csat" → "2022학년도 수능")
    - subjects: 과목코드 → 한글명 (app.js 의 SUBJECTS 와 동일하게 맞춘다)
    - routes: sitemap.xml 의 문항이 아닌 정적 라우트 (Worker 가 canonical 을 채울 대상)

    이미지 폭·높이는 og:image:width/height 로 쓰려고 PNG 헤더(IHDR)에서 직접 읽는다.

주의:
    data.js 나 sitemap.xml 이 바뀌면 이 스크립트를 다시 돌려 worker/seo-meta.js 를
    갱신해야 한다. 검증 스크립트(scripts/verify_worker_seo.mjs)가 드리프트를 잡는다.
"""
import json
import re
import struct
import sys
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.stdout.reconfigure(encoding="utf-8")

BASE = "https://selecq.com"
DATA_JS = ROOT / "webapp" / "data.js"
SITEMAP = ROOT / "webapp" / "sitemap.xml"
DEST = ROOT / "worker" / "seo-meta.js"

KEY_RE = re.compile(r"^(\d{4})_(csat|mock06|mock09)/([a-z_]+)/q(\d{2})$")
LOC_RE = re.compile(r"<loc>([^<]+)</loc>")


def load_data():
    """webapp/data.js 는 `window.APP_DATA = {...};` 한 줄이다 — JSON 부분만 떼어 읽는다."""
    raw = DATA_JS.read_text(encoding="utf-8").strip()
    head = "window.APP_DATA"
    if not raw.startswith(head):
        raise SystemExit("data.js 형식이 예상과 다릅니다: %r…" % raw[:40])
    body = raw[len(head):].lstrip()
    if not body.startswith("="):
        raise SystemExit("data.js 에서 '=' 를 찾지 못했습니다")
    body = body[1:].strip()
    if body.endswith(";"):
        body = body[:-1]
    return json.loads(body)


def png_size(path):
    """PNG IHDR 에서 (width, height). 실패하면 (None, None)."""
    try:
        with path.open("rb") as f:
            head = f.read(24)
        if head[:8] != b"\x89PNG\r\n\x1a\n" or head[12:16] != b"IHDR":
            return None, None
        return struct.unpack(">II", head[16:24])
    except OSError:
        return None, None


def sitemap_routes():
    """sitemap.xml 의 문항(/q/…) 이 아닌 정적 라우트 목록. '/' 는 맨 앞."""
    locs = LOC_RE.findall(SITEMAP.read_text(encoding="utf-8"))
    routes = []
    for loc in locs:
        path = loc[len(BASE):] if loc.startswith(BASE) else loc
        if not path or path.startswith("/q/"):
            continue
        if path not in routes:
            routes.append(path)
    return ["/"] + sorted(r for r in routes if r != "/")


def main():
    data = load_data()
    questions = data["questions"]
    taxonomy = data["taxonomy"]

    units, types, subjects, exams = {}, {}, {}, {}
    for subj_code, subj in taxonomy.items():
        subjects[subj_code] = "공통" if subj["name"] == "공통과목" else subj["name"]
        for unit in subj["units"]:
            units[unit["code"]] = [unit["name"], unit.get("book") or ""]
            for t in unit["types"]:
                types[t["code"]] = t["name"]

    rows, problems = {}, []
    for q in questions:
        key = q["key"]
        if not KEY_RE.match(key):
            problems.append("문항 key 규칙 밖: %s" % key)
            continue
        if q.get("unit") not in units:
            problems.append("단원 코드 없음: %s (%s)" % (key, q.get("unit")))
        if q.get("type") not in types:
            problems.append("유형 코드 없음: %s (%s)" % (key, q.get("type")))
        img = q.get("img") or ""
        w, h = png_size(ROOT / "webapp" / img) if img else (None, None)
        if w is None:
            problems.append("문항 이미지 없음/깨짐: %s (%s)" % (key, img))
        exams.setdefault(key.split("/")[0], q["examLabel"])
        rows[key] = [
            q.get("unit") or "",
            q.get("type") or "",
            q.get("points"),
            q.get("difficulty") or "",
            img,
            w,
            h,
        ]

    if problems:
        print("⚠️  확인 필요 %d건" % len(problems))
        for p in problems[:20]:
            print("   -", p)

    routes = sitemap_routes()
    generated = date.today().isoformat()

    out = []
    out.append("/* 자동 생성 파일 — 직접 고치지 말고 scripts/build_seo_meta.py 를 고쳐서 다시 생성하세요.")
    out.append(" *")
    out.append(" * 문항별 SEO 메타데이터 (worker/index.js 전용).")
    out.append(" *   원본: webapp/data.js (문항 782개) + webapp/sitemap.xml (정적 라우트)")
    out.append(" *   생성: python scripts/build_seo_meta.py")
    out.append(" *   생성일: %s" % generated)
    out.append(" *")
    out.append(" * questions[key] 필드 순서:")
    out.append(" *   [0] 단원코드   [1] 유형코드   [2] 배점   [3] 난이도(하/중/상, 없으면 \"\")")
    out.append(" *   [4] 이미지경로 [5] 이미지폭   [6] 이미지높이 (og:image:width/height)")
    out.append(" */")
    out.append("export default {")
    out.append('  "origin": %s,' % json.dumps(BASE))
    out.append('  "generatedAt": %s,' % json.dumps(generated))
    out.append('  "count": %d,' % len(rows))
    out.append('  "subjects": %s,' % json.dumps(subjects, ensure_ascii=False, sort_keys=True))
    out.append('  "exams": %s,' % json.dumps(exams, ensure_ascii=False, sort_keys=True))
    out.append('  "units": %s,' % json.dumps(units, ensure_ascii=False, sort_keys=True))
    out.append('  "types": %s,' % json.dumps(types, ensure_ascii=False, sort_keys=True))
    out.append('  "routes": %s,' % json.dumps(routes, ensure_ascii=False))
    out.append('  "questions": {')
    keys = sorted(rows)
    for i, key in enumerate(keys):
        comma = "," if i < len(keys) - 1 else ""
        out.append("    %s: %s%s" % (json.dumps(key), json.dumps(rows[key], ensure_ascii=False), comma))
    out.append("  }")
    out.append("};")

    text = "\n".join(out) + "\n"
    DEST.write_text(text, encoding="utf-8")

    print("문항 %d개 · 단원 %d · 유형 %d · 시험 %d · 정적 라우트 %d"
          % (len(rows), len(units), len(types), len(exams), len(routes)))
    print("→ %s  (%.1f KB)" % (DEST.relative_to(ROOT), len(text.encode("utf-8")) / 1024))


if __name__ == "__main__":
    main()
