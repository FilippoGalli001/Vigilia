// Built from src/clock.ts by scripts/build-demo.ts: types stripped, nothing else changed.
                                         

/** Display label for a dinner minute, given an origin such as "19:00". */
export function clockLabel(origin        , minute        )         {
  const [h, m] = origin.split(':').map(Number)                    ;
  const total = h * 60 + m + minute;
  const hh = Math.floor((((total % 1440) + 1440) % 1440) / 60);
  const mm = (((total % 60) + 60) % 60);
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

/**
 * Dinner clock. `manual` is set explicitly (tests, recorded replays, demos);
 * `scaled` follows wall time from an anchor, optionally accelerated.
 */
                   
                                   
                                                                                    

export function clockNow(clock       , wallMs        )         {
  if (clock.mode === 'manual') return clock.now;
  return clock.anchorMinute + Math.floor((wallMs - clock.anchorMs) / clock.msPerMinute);
}
