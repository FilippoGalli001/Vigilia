// Layout checks shared by the browser checks: text on the timeline bars is
// never covered by a marker, a marker line never shows through a bar it
// crosses, marker labels never overlap each other or a bar, no label is cut
// with an ellipsis, and the page never scrolls sideways.

/** Problems found on the timeline of the page, as readable strings. */
export async function timelineProblems(page) {
  return page.evaluate(() => {
    const out = [];
    const bars = [...document.querySelectorAll('.bar:not(.entering)')];
    for (const bar of bars) {
      const br = bar.getBoundingClientRect();
      if (br.width < 2) continue;
      for (const span of bar.querySelectorAll('.b-label,.b-time')) {
        const cs = getComputedStyle(span);
        if (!span.textContent.trim() || cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = span.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        if (span.scrollWidth > span.clientWidth + 1) out.push(`cut: "${span.textContent}"`);
        const x0 = Math.max(r.left, br.left) + 1;
        const x1 = Math.min(r.right, br.right) - 1;
        const y = r.top + r.height / 2;
        for (let k = 0; k <= 8 && x1 > x0; k++) {
          const el = document.elementFromPoint(x0 + ((x1 - x0) * k) / 8, y);
          if (el && !bar.contains(el)) { out.push(`covered: "${span.textContent}" by ${el.closest('.m,.co,.bar')?.className ?? el.tagName}`); break; }
        }
      }
    }
    // Marker lines sit behind the bars. A bar a line crosses must not let it show
    // through: full opacity and no translucent fill.
    const lines = [...document.querySelectorAll('#markers .m')].map((m) => m.getBoundingClientRect().left);
    // rgba(r, g, b, a) with a below 1.
    const translucent = (v) => [...v.matchAll(/rgba\(\s*\d+,\s*\d+,\s*\d+,\s*([\d.]+)\s*\)/g)].some((m) => Number(m[1]) < 1);
    for (const bar of document.querySelectorAll('.bar:not(.entering)')) {
      const br = bar.getBoundingClientRect();
      if (br.width < 2 || bar.classList.contains('s-before')) continue; // the "before" outline is meant to be empty
      if (!lines.some((x) => x > br.left + 1 && x < br.right - 1)) continue;
      const cs = getComputedStyle(bar);
      // A gradient covers the fill colour; without one, the fill colour is what hides the line.
      const fill = cs.backgroundImage !== 'none' ? cs.backgroundImage : cs.backgroundColor;
      if (cs.opacity !== '1' || translucent(fill)) {
        out.push(`line shows through: "${bar.querySelector('.b-label')?.textContent || bar.className}"`);
      }
    }
    const labels = [...document.querySelectorAll('#markers .m span')].map((s) => ({ t: s.textContent, r: s.getBoundingClientRect() }));
    const hit = (a, b) => a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 && b.top < a.bottom - 1;
    for (let i = 0; i < labels.length; i++) {
      for (let j = i + 1; j < labels.length; j++) if (hit(labels[i].r, labels[j].r)) out.push(`labels overlap: "${labels[i].t}" / "${labels[j].t}"`);
      for (const bar of bars) if (hit(labels[i].r, bar.getBoundingClientRect())) out.push(`label on a bar: "${labels[i].t}"`);
      const body = document.getElementById('tlBody').getBoundingClientRect();
      if (labels[i].r.left < body.left - 2 || labels[i].r.right > body.right + 2) out.push(`label outside the timeline: "${labels[i].t}"`);
    }
    return out;
  });
}

export async function scrollsSideways(page) {
  return page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
}
