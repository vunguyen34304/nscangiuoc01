"use client"; // Cần dòng này nếu dùng Next.js App Router

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

// Gọi qua proxy của Next.js (khai báo trong next.config.ts) để tránh lỗi CORS và http/https.
const API_URL = "https://personalfinance.tryasp.net/api/StationData";
const INDEX_API_URL = "https://personalfinance.tryasp.net/api/stationdata/index";
const LATEST_API_URL = "https://personalfinance.tryasp.net/api/StationData/latest";
const REFRESH_MS = 1 * 60 * 1000; // cập nhật giá trị mới mỗi 5 phút
const FLOW_UNIT = "m³/h"; // đơn vị lưu lượng

const STATIONS = ["1725a", "1725b"] as const;
type StationName = (typeof STATIONS)[number];
type Metric = "level" | "flow" | "index" | "total";
type Resolution = "raw" | "30m" | "1h" | "day" | "month";

// Cấu hình hiển thị từng giếng. maxLevel = mực nước ứng với bể đầy (chỉnh theo thực tế)
const WELLS: { name: StationName; title: string; out: string; maxLevel: number; tone: string }[] = [
  { name: "1725a", title: "Giếng 1", out: "Out 1", maxLevel: 40, tone: "#2563eb" },
  { name: "1725b", title: "Giếng 2", out: "Out 2", maxLevel: 40, tone: "#0d9488" },
];

interface StationLatest {
  name: string;
  level: number | null;
  flow: number | null;
  timestamp: string | null;
  indexValue: number | null;
  indexTimestamp: string | null;
}

interface WellState {
  level: number | null;
  flow: number | null;
  index: number | null;
  dayTotal: number | null;
  timestamp: string | null;
  error: string;
}

interface StationRecord {
  name: string;
  level: number | null;
  flow: number | null;
  timestamp: string;
}

interface IndexRecord {
  name: string;
  indexValue: number | null;
  timestamp: string;
}

interface RawRow {
  name: string;
  timestamp: string;
  level: number | null;
  flow: number | null;
  index: number | null;
}

interface Row extends RawRow {
  total: number | null; // chỉ số hiện tại - chỉ số đầu tiên của ngày (hoặc tháng)
}

const RESOLUTIONS: { key: Resolution; label: string }[] = [
  { key: "raw", label: "Gốc (5 phút)" },
  { key: "30m", label: "30 phút" },
  { key: "1h", label: "1 giờ" },
  { key: "day", label: "Ngày" },
  { key: "month", label: "Tháng" },
];

const METRICS: Record<Metric, { label: string; unit: string; color: string }> = {
  level: { label: "Mực nước", unit: "m", color: "#0e7490" },
  flow: { label: "Lưu lượng", unit: FLOW_UNIT, color: "#c2410c" },
  index: { label: "Chỉ số đồng hồ", unit: "m³", color: "#7c3aed" },
  total: { label: "Tổng ngày", unit: "m³", color: "#15803d" },
};

const PAGE_SIZE = 50;
const LOGO_URL = "https://bavitech.com/wp-content/uploads/2022/10/Logo-Bavitech-png.png";

// Số có thể là null (cảm biến mất tín hiệu) nên luôn qua hàm này
const fmtNum = (v: number | null | undefined) => (typeof v === "number" ? v.toFixed(2) : "—");

const fmtTime = (iso: string) =>
  new Date(iso).toLocaleString("vi-VN", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });

// Hiển thị thời gian theo độ chi tiết đang chọn
const fmtBucket = (iso: string, res: Resolution) => {
  const d = new Date(iso);
  if (res === "day") return d.toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit", year: "numeric" });
  if (res === "month") return d.toLocaleDateString("vi-VN", { month: "2-digit", year: "numeric" });
  return fmtTime(iso);
};

// Khoá gộp nhóm. Dùng cắt chuỗi (timestamp không có múi giờ) để khỏi bị lệch giờ.
const bucketKey = (ts: string, res: Resolution) => {
  switch (res) {
    case "30m":
      return `${ts.slice(0, 14)}${Number(ts.slice(14, 16)) < 30 ? "00" : "30"}:00`;
    case "1h":
      return `${ts.slice(0, 13)}:00:00`;
    case "day":
      return `${ts.slice(0, 10)}T00:00:00`;
    case "month":
      return `${ts.slice(0, 7)}-01T00:00:00`;
    default:
      return ts;
  }
};

// Tổng = chỉ số hiện tại - chỉ số đầu tiên của ngày (xem theo tháng thì tính theo tháng)
function withTotals(base: RawRow[], res: Resolution): Row[] {
  const firstOf = new Map<string, number>();
  return base.map((r) => {
    const period = res === "month" ? r.timestamp.slice(0, 7) : r.timestamp.slice(0, 10);
    if (r.index !== null && !firstOf.has(period)) firstOf.set(period, r.index);
    const first = firstOf.get(period);
    return { ...r, total: r.index !== null && first !== undefined ? r.index - first : null };
  });
}

// Gộp theo khoảng: mực nước, lưu lượng lấy trung bình; chỉ số và tổng lấy giá trị cuối khoảng
function aggregate(rows: Row[], res: Resolution): Row[] {
  if (res === "raw") return rows;
  const map = new Map<
    string,
    { name: string; ls: number; lc: number; fs: number; fc: number; index: number | null; total: number | null }
  >();
  for (const r of rows) {
    const key = bucketKey(r.timestamp, res);
    let b = map.get(key);
    if (!b) {
      b = { name: r.name, ls: 0, lc: 0, fs: 0, fc: 0, index: null, total: null };
      map.set(key, b);
    }
    if (r.level !== null) {
      b.ls += r.level;
      b.lc++;
    }
    if (r.flow !== null) {
      b.fs += r.flow;
      b.fc++;
    }
    if (r.index !== null) {
      b.index = r.index;
      b.total = r.total;
    }
  }
  return [...map.entries()].map(([timestamp, b]) => ({
    name: b.name,
    timestamp,
    level: b.lc ? b.ls / b.lc : null,
    flow: b.fc ? b.fs / b.fc : null,
    index: b.index,
    total: b.total,
  }));
}

// Chia [from, to] (yyyy-MM-dd) thành các đoạn tối đa `days` ngày
function splitRange(from: string, to: string, days: number): [string, string][] {
  const DAY = 86400000;
  const iso = (d: Date) => d.toISOString().slice(0, 10);
  const out: [string, string][] = [];
  let cur = new Date(`${from}T00:00:00Z`).getTime();
  const end = new Date(`${to}T00:00:00Z`).getTime();
  while (cur <= end) {
    const e = Math.min(cur + (days - 1) * DAY, end);
    out.push([iso(new Date(cur)), iso(new Date(e))]);
    cur = e + DAY;
  }
  return out;
}

async function getJson<T>(url: string, signal: AbortSignal): Promise<T> {
  const res = await fetch(url, { cache: "no-store", signal });
  if (!res.ok) throw new Error(`Máy chủ trả về lỗi ${res.status} (${url.split("?")[0]})`);
  return res.json();
}

export default function StationDataViewer() {
  const [name, setName] = useState<StationName>("1725a");
  const [from, setFrom] = useState("");
  const [ready, setReady] = useState(false);
  const [to, setTo] = useState("");
  const [base, setBase] = useState<RawRow[]>([]);
  const [res, setRes] = useState<Resolution>("raw");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [warn, setWarn] = useState("");
  const [metric, setMetric] = useState<Metric>("level");
  const [page, setPage] = useState(0);
  const [requestUrl, setRequestUrl] = useState("");
  const [rawCount, setRawCount] = useState<{ data: number; index: number } | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const fetchData = useCallback(async () => {
    // Huỷ request cũ để kết quả cũ không ghi đè kết quả mới
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;

    setLoading(true);
    setError("");
    setWarn("");
    try {
      if (!from) throw new Error("Hãy chọn ngày bắt đầu");
      // Backend mặc định chỉ trả tối đa 5000 bản ghi/lần gọi, nên chia khoảng ngày thành
      // các đoạn 14 ngày (~4000 bản ghi) rồi gọi song song và ghép lại
      const chunks = splitRange(from, to || from, 14);
      if (!chunks.length) throw new Error("'Đến ngày' không được nhỏ hơn 'Từ ngày'");
      const mkUrl = (base: string, c: [string, string]) =>
        `${base}?${new URLSearchParams({ name, from: c[0], to: c[1] }).toString()}`;
      setRequestUrl(`${mkUrl(API_URL, chunks[0])}  +  ${mkUrl(INDEX_API_URL, chunks[0])}  (${chunks.length} đoạn)`);

      const [dRes, iRes] = await Promise.all([
        Promise.allSettled(chunks.map((c) => getJson<StationRecord[]>(mkUrl(API_URL, c), ctrl.signal))),
        Promise.allSettled(chunks.map((c) => getJson<IndexRecord[]>(mkUrl(INDEX_API_URL, c), ctrl.signal))),
      ]);
      if (ctrl.signal.aborted) return;

      const dFail = dRes.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      const iFail = iRes.filter((r): r is PromiseRejectedResult => r.status === "rejected");
      if (dFail.length === dRes.length && iFail.length === iRes.length) throw dFail[0].reason;

      const warns: string[] = [];
      if (dFail.length) warns.push(`Thiếu mực nước/lưu lượng (${dFail.length}/${dRes.length} đoạn lỗi): ${dFail[0].reason?.message ?? dFail[0].reason}`);
      if (iFail.length) warns.push(`Thiếu chỉ số đồng hồ (${iFail.length}/${iRes.length} đoạn lỗi): ${iFail[0].reason?.message ?? iFail[0].reason}`);
      setWarn(warns.join(" · "));

      const rawData = dRes.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
      const rawIndex = iRes.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
      setRawCount({ data: rawData.length, index: rawIndex.length });

      // Lọc lại ở phía trình duyệt, phòng khi API bỏ qua một số tham số
      const fromT = from ? new Date(`${from}T00:00:00`).getTime() : -Infinity;
      const toT = to ? new Date(`${to}T23:59:59`).getTime() : Infinity;
      const ok = (n: string | undefined, ts: string) => {
        const t = new Date(ts).getTime();
        return n?.toLowerCase() === name && t >= fromT && t <= toT;
      };

      // Ghép 2 nguồn theo timestamp
      const map = new Map<string, RawRow>();
      const get = (ts: string, n: string) => {
        let r = map.get(ts);
        if (!r) {
          r = { name: n, timestamp: ts, level: null, flow: null, index: null };
          map.set(ts, r);
        }
        return r;
      };
      for (const d of rawData) {
        if (!ok(d.name, d.timestamp)) continue;
        const r = get(d.timestamp, d.name);
        r.level = d.level;
        r.flow = d.flow;
      }
      for (const d of rawIndex) {
        if (!ok(d.name, d.timestamp)) continue;
        get(d.timestamp, d.name).index = d.indexValue;
      }

      const merged = [...map.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
      setBase(merged);
      setPage(0);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      setBase([]);
      setRawCount(null);
      setError(
        e instanceof Error
          ? `${e.message}. Nếu là lỗi "Failed to fetch", hãy kiểm tra CORS hoặc nội dung hỗn hợp http/https.`
          : "Không tải được dữ liệu"
      );
    } finally {
      if (abortRef.current === ctrl) setLoading(false);
    }
  }, [name, from, to]);

  // Chỉ chạy trên trình duyệt: điền ngày hôm nay (dạng YYYY-MM-DD, theo giờ máy)
  useEffect(() => {
    setFrom(new Date().toLocaleDateString("sv-SE"));
    setReady(true);
  }, []);

  // Tự tải lại khi đổi trạm, ngày (chờ 400ms để không gọi khi đang gõ)
  useEffect(() => {
    if (!ready) return;
    const id = setTimeout(fetchData, 400);
    return () => clearTimeout(id);
  }, [ready, fetchData]);

  const changeRes = (r: Resolution) => {
    setRes(r);
    setPage(0);
  };

  const rows = useMemo(() => withTotals(base, res), [base, res]);
  const display = useMemo(() => aggregate(rows, res), [rows, res]);
  const totalLabel = res === "month" ? "Tổng tháng" : "Tổng ngày";

  const stats = useMemo(() => {
    if (!rows.length) return null;
    const calc = (key: "level" | "flow") => {
      const v = rows.map((d) => d[key]).filter((x): x is number => typeof x === "number");
      if (!v.length) return null;
      return {
        min: Math.min(...v),
        max: Math.max(...v),
        avg: v.reduce((a, b) => a + b, 0) / v.length,
        last: v[v.length - 1],
      };
    };
    const withIdx = rows.filter((d) => d.index !== null);
    const idx = withIdx.length
      ? {
          first: withIdx[0].index as number,
          last: withIdx[withIdx.length - 1].index as number,
          total: withIdx[withIdx.length - 1].total,
        }
      : null;
    return { level: calc("level"), flow: calc("flow"), idx };
  }, [rows]);

  const exportCsv = () => {
    const head = `name,timestamp,level,flow,index,${res === "month" ? "total_month" : "total_day"}`;
    const lines = [
      head,
      ...display.map((d) => `${d.name},${d.timestamp},${d.level ?? ""},${d.flow ?? ""},${d.index ?? ""},${d.total ?? ""}`),
    ];
    const blob = new Blob(["\ufeff" + lines.join("\n")], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `${name}_${res}_${from || "all"}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  };

  const pageCount = Math.ceil(display.length / PAGE_SIZE);
  const tableRows = [...display].reverse().slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const metricLabel = (m: Metric) => (m === "total" ? totalLabel : METRICS[m].label);

  return (
    <div className="sd">
      <style>{css}</style>

      <header className="sd-head">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={LOGO_URL} alt="Bavitech" className="sd-logo" />
        <div>
          <h1>Dữ liệu trạm quan trắc</h1>
          <p>Mực nước, lưu lượng và chỉ số đồng hồ theo thời gian, trạm {name}</p>
        </div>
      </header>

      <WellsPanel />

      <section className="sd-filters">
        <div className="sd-seg" role="tablist" aria-label="Chọn trạm">
          {STATIONS.map((s) => (
            <button
              key={s}
              role="tab"
              aria-selected={name === s}
              className={name === s ? "on" : ""}
              onClick={() => setName(s)}
            >
              {s}
            </button>
          ))}
        </div>

        <label>
          Từ ngày
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </label>
        <label>
          Đến ngày
          <input type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} />
        </label>
        <label>
          Xem theo
          <div className="sd-seg" role="tablist" aria-label="Độ chi tiết">
            {RESOLUTIONS.map((r) => (
              <button
                key={r.key}
                role="tab"
                aria-selected={res === r.key}
                className={res === r.key ? "on" : ""}
                onClick={() => changeRes(r.key)}
              >
                {r.label}
              </button>
            ))}
          </div>
        </label>

        <button className="sd-go" onClick={fetchData} disabled={loading}>
          {loading ? "Đang tải…" : "Xem dữ liệu"}
        </button>
      </section>

      {/* {requestUrl && (
        <p className="sd-debug">
          Đã gọi <code>{requestUrl}</code> · API trả về {rawCount?.data ?? "—"} bản ghi đo + {rawCount?.index ?? "—"} bản
          ghi chỉ số · hiển thị {display.length} dòng
          {base.length > 0 && ` (${fmtTime(base[0].timestamp)} → ${fmtTime(base[base.length - 1].timestamp)})`}
        </p>
      )} */}

      {error && <div className="sd-error">{error}</div>}
      {warn && <div className="sd-warn">{warn}</div>}

      {!error && !loading && base.length === 0 && (
        <div className="sd-empty">Không có dữ liệu trong khoảng này. Thử chọn ngày khác.</div>
      )}

      {stats && (
        <>
          <section className="sd-stats">
            {(["level", "flow"] as const).map((m) => (
              <div key={m} className="sd-stat">
                <h3>{METRICS[m].label}</h3>
                <div className="big" style={{ color: METRICS[m].color }}>
                  {fmtNum(stats[m]?.last)} <span>{METRICS[m].unit}</span>
                </div>
                <dl>
                  <div>
                    <dt>Thấp nhất</dt>
                    <dd>{fmtNum(stats[m]?.min)}</dd>
                  </div>
                  <div>
                    <dt>Trung bình</dt>
                    <dd>{fmtNum(stats[m]?.avg)}</dd>
                  </div>
                  <div>
                    <dt>Cao nhất</dt>
                    <dd>{fmtNum(stats[m]?.max)}</dd>
                  </div>
                </dl>
              </div>
            ))}

            <div className="sd-stat">
              <h3>Chỉ số đồng hồ</h3>
              <div className="big" style={{ color: METRICS.index.color }}>
                {fmtNum(stats.idx?.last)} <span>{METRICS.index.unit}</span>
              </div>
              <dl>
                <div>
                  <dt>Chỉ số đầu kỳ</dt>
                  <dd>{fmtNum(stats.idx?.first)}</dd>
                </div>
                <div>
                  <dt>{totalLabel} (mới nhất)</dt>
                  <dd>{fmtNum(stats.idx?.total)}</dd>
                </div>
              </dl>
            </div>
          </section>

          <section className="sd-chart">
            <div className="sd-chart-head">
              <div className="sd-seg">
                {(Object.keys(METRICS) as Metric[]).map((m) => (
                  <button key={m} className={metric === m ? "on" : ""} onClick={() => setMetric(m)}>
                    {metricLabel(m)}
                  </button>
                ))}
              </div>
              <span className="muted">
                {display.length.toLocaleString("vi-VN")} điểm · mới nhất{" "}
                {fmtBucket(display[display.length - 1].timestamp, res)}
              </span>
            </div>
            <LineChart data={display} metric={metric} res={res} label={metricLabel(metric)} />
          </section>

          <section className="sd-table">
            <div className="sd-chart-head">
              <h2>Bảng dữ liệu</h2>
              <button className="sd-ghost" onClick={exportCsv}>
                Tải CSV
              </button>
            </div>
            {res !== "raw" && (
              <p className="muted" style={{ margin: "0 0 10px" }}>
                Mực nước và lưu lượng là giá trị trung bình trong khoảng; chỉ số và {totalLabel.toLowerCase()} lấy giá trị cuối
                khoảng.
              </p>
            )}
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th>Thời gian</th>
                    <th>Mực nước (m)</th>
                    <th>Lưu lượng ({FLOW_UNIT})</th>
                    <th>Chỉ số đồng hồ (m³)</th>
                    <th>{totalLabel} (m³)</th>
                  </tr>
                </thead>
                <tbody>
                  {tableRows.map((r) => (
                    <tr key={r.timestamp}>
                      <td>{fmtBucket(r.timestamp, res)}</td>
                      <td>{fmtNum(r.level)}</td>
                      <td>{fmtNum(r.flow)}</td>
                      <td>{fmtNum(r.index)}</td>
                      <td>{fmtNum(r.total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {pageCount > 1 && (
              <div className="sd-pager">
                <button className="sd-ghost" disabled={page === 0} onClick={() => setPage((p) => p - 1)}>
                  Trang trước
                </button>
                <span className="muted">
                  Trang {page + 1} / {pageCount}
                </span>
                <button className="sd-ghost" disabled={page >= pageCount - 1} onClick={() => setPage((p) => p + 1)}>
                  Trang sau
                </button>
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

/* ---------- Hiển thị các giếng (cập nhật mỗi 5 phút) ---------- */

function WellsPanel() {
  const [wells, setWells] = useState<Record<string, WellState>>({});
  const [updated, setUpdated] = useState<Date | null>(null);
  const [busy, setBusy] = useState(false);
  const ctrlRef = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    setBusy(true);
    const today = new Date().toLocaleDateString("sv-SE");

    const entries = await Promise.all(
      WELLS.map(async (w) => {
        const [lat, idx] = await Promise.allSettled([
          getJson<StationLatest>(`${LATEST_API_URL}?name=${w.name}`, ctrl.signal),
          getJson<IndexRecord[]>(`${INDEX_API_URL}?name=${w.name}&from=${today}&to=${today}`, ctrl.signal),
        ]);
        const st: WellState = { level: null, flow: null, index: null, dayTotal: null, timestamp: null, error: "" };
        if (lat.status === "fulfilled") {
          st.level = lat.value.level;
          st.flow = lat.value.flow;
          st.index = lat.value.indexValue;
          st.timestamp = lat.value.timestamp;
        } else {
          st.error = lat.reason?.message ?? "Không tải được dữ liệu";
        }
        // Tổng ngày = chỉ số hiện tại - chỉ số đầu tiên của hôm nay
        if (idx.status === "fulfilled") {
          const list = idx.value
            .filter((d) => d.name?.toLowerCase() === w.name && typeof d.indexValue === "number")
            .sort((a, b) => a.timestamp.localeCompare(b.timestamp));
          if (list.length) {
            const first = list[0].indexValue as number;
            const cur = st.index ?? (list[list.length - 1].indexValue as number);
            st.index = cur;
            st.dayTotal = cur - first;
          }
        }
        return [w.name, st] as const;
      })
    );
    if (ctrl.signal.aborted) return;

    // Lỗi thì giữ giá trị cũ, chỉ hiện thông báo lỗi
    setWells((prev) => {
      const next = { ...prev };
      for (const [n, st] of entries) next[n] = st.error && prev[n] ? { ...prev[n], error: st.error } : st;
      return next;
    });
    setUpdated(new Date());
    setBusy(false);
  }, []);

  useEffect(() => {
    load();
    const id = setInterval(load, REFRESH_MS);
    return () => {
      clearInterval(id);
      ctrlRef.current?.abort();
    };
  }, [load]);

  return (
    <section className="sd-wells-wrap">
      <div className="sd-chart-head">
        <h2>Hiện trạng các giếng</h2>
        <span className="muted">
          {updated ? `Cập nhật lúc ${updated.toLocaleTimeString("vi-VN")} · ` : ""}tự động mỗi 5 phút{" "}
          <button className="sd-ghost" onClick={load} disabled={busy}>
            {busy ? "Đang tải…" : "Làm mới"}
          </button>
        </span>
      </div>
      <div className="sd-wells">
        {WELLS.map((w) => (
          <WellCard key={w.name} cfg={w} s={wells[w.name]} />
        ))}
      </div>
    </section>
  );
}

function WellCard({ cfg, s }: { cfg: (typeof WELLS)[number]; s?: WellState }) {
  const TH = 130; // chiều cao bể
  const pct = s?.level != null ? Math.min(Math.max(s.level / cfg.maxLevel, 0), 1) : 0;
  const fh = TH * pct;
  return (
    <div className="sd-well">
      <div className="sd-chart-head" style={{ marginBottom: 4 }}>
        <h3>{cfg.title}</h3>
        <span className="muted">Trạm {cfg.name}</span>
      </div>
      <svg viewBox="0 0 560 190" className="sd-svg" role="img" aria-label={`Sơ đồ ${cfg.title}`}>
        {/* bể nước */}
        <rect x={20} y={10} width={52} height={TH} rx={3} className="w-tank" />
        <rect x={21} y={10 + TH - fh} width={50} height={fh} fill={cfg.tone} opacity={0.45} />
        {fh > 0 && <line x1={21} x2={71} y1={10 + TH - fh} y2={10 + TH - fh} stroke={cfg.tone} strokeDasharray="3 2" />}
        <text x={46} y={162} className="w-val">{fmtNum(s?.level)}</text>
        <text x={46} y={177} className="w-lab" textAnchor="middle">m</text>

        {/* đường ống */}
        <line x1={72} x2={505} y1={75} y2={75} className="w-pipe" />
        <polygon points="505,66 530,75 505,84" fill={cfg.tone} />
        <text x={528} y={60} className="w-lab" textAnchor="end">{cfg.out}</text>

        {/* bơm */}
        <line x1={140} x2={140} y1={56} y2={75} className="w-pipe" strokeWidth={2} />
        <circle cx={140} cy={42} r={14} className="w-box" />
        <text x={140} y={47} className="w-val">M</text>

        {/* van */}
        <polygon points="190,66 200,75 190,84 180,75" className="w-box" />

        {/* đồng hồ lưu lượng */}
        <rect x={252} y={63} width={36} height={24} rx={4} className="w-box" />
        <text x={270} y={79} className="w-val" style={{ fontSize: 11 }}>FM</text>

        <text x={270} y={20} className="w-lab" textAnchor="middle">Tổng (m³)</text>
        <rect x={222} y={26} width={96} height={24} rx={4} className="w-box" />
        <text x={270} y={43} className="w-val">{fmtNum(s?.index)}</text>

        <text x={400} y={20} className="w-lab" textAnchor="middle">Tổng ngày (m³)</text>
        <rect x={352} y={26} width={96} height={24} rx={4} className="w-box" />
        <text x={400} y={43} className="w-val" style={{ fill: "var(--accent)" }}>{fmtNum(s?.dayTotal)}</text>

        <rect x={222} y={100} width={96} height={24} rx={4} className="w-box" />
        <text x={270} y={117} className="w-val">{fmtNum(s?.flow)}</text>
        <text x={270} y={138} className="w-lab" textAnchor="middle">{FLOW_UNIT}</text>
      </svg>
      <div className="muted">
        {s?.timestamp ? `Dữ liệu lúc ${fmtTime(s.timestamp)}` : s ? "Chưa có dữ liệu" : "Đang tải…"}
      </div>
      {s?.error && <div className="sd-error" style={{ marginTop: 8 }}>{s.error}</div>}
    </div>
  );
}

/* ---------- Biểu đồ đường bằng SVG, không cần thư viện ---------- */

function LineChart({ data: allData, metric, res, label }: { data: Row[]; metric: Metric; res: Resolution; label: string }) {
  // Bỏ các bản ghi không có giá trị của chỉ số đang xem
  const data = useMemo<Row[]>(() => allData.filter((d) => typeof d[metric] === "number"), [allData, metric]);
  if (!data.length) return <div className="sd-empty">Không có giá trị {label.toLowerCase()} trong khoảng này.</div>;
  return <LineChartInner data={data} metric={metric} res={res} label={label} />;
}

function LineChartInner({ data, metric, res, label }: { data: Row[]; metric: Metric; res: Resolution; label: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const W = 900;
  const H = 320;
  const pad = { l: 64, r: 16, t: 16, b: 32 };

  const { points, yMin, yMax, t0, t1 } = useMemo(() => {
    const vals = data.map((d) => d[metric] as number);
    let lo = Math.min(...vals);
    let hi = Math.max(...vals);
    if (lo === hi) {
      lo -= 1;
      hi += 1;
    }
    const margin = (hi - lo) * 0.08;
    const yMin = lo - margin;
    const yMax = hi + margin;
    const t0 = new Date(data[0].timestamp).getTime();
    const t1 = new Date(data[data.length - 1].timestamp).getTime();
    const span = t1 - t0 || 1;
    const points = data.map((d) => ({
      x: pad.l + ((new Date(d.timestamp).getTime() - t0) / span) * (W - pad.l - pad.r),
      y: pad.t + (1 - ((d[metric] as number) - yMin) / (yMax - yMin)) * (H - pad.t - pad.b),
    }));
    return { points, yMin, yMax, t0, t1 };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, metric]);

  const color = METRICS[metric].color;
  const path = points.map((p, i) => `${i ? "L" : "M"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const yTicks = Array.from({ length: 5 }, (_, i) => yMin + ((yMax - yMin) * i) / 4);
  const xTicks = Array.from({ length: 5 }, (_, i) => t0 + ((t1 - t0) * i) / 4);
  const showDots = points.length <= 60;

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = ((e.clientX - rect.left) / rect.width) * W;
    let best = 0;
    let bestDist = Infinity;
    points.forEach((p, i) => {
      const d = Math.abs(p.x - x);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    setHover(best);
  };

  const h = hover !== null ? { p: points[hover], d: data[hover] } : null;
  const tickFmt = (t: number) => {
    const iso = new Date(t).toLocaleString("sv-SE").replace(" ", "T");
    if (res === "day") return new Date(t).toLocaleDateString("vi-VN", { day: "2-digit", month: "2-digit" });
    if (res === "month") return new Date(t).toLocaleDateString("vi-VN", { month: "2-digit", year: "numeric" });
    void iso;
    return new Date(t).toLocaleString("vi-VN", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
  };

  return (
    <svg
      viewBox={`0 0 ${W} ${H}`}
      className="sd-svg"
      onMouseMove={onMove}
      onMouseLeave={() => setHover(null)}
      role="img"
      aria-label={`Biểu đồ ${label}`}
    >
      {yTicks.map((v) => {
        const y = pad.t + (1 - (v - yMin) / (yMax - yMin)) * (H - pad.t - pad.b);
        return (
          <g key={v}>
            <line x1={pad.l} x2={W - pad.r} y1={y} y2={y} stroke="var(--line)" />
            <text x={pad.l - 8} y={y + 4} textAnchor="end" className="tick">
              {v.toFixed(2)}
            </text>
          </g>
        );
      })}
      {xTicks.map((t, i) => {
        const x = pad.l + ((t - t0) / ((t1 - t0) || 1)) * (W - pad.l - pad.r);
        return (
          <text key={i} x={x} y={H - 8} textAnchor={i === 0 ? "start" : i === 4 ? "end" : "middle"} className="tick">
            {tickFmt(t)}
          </text>
        );
      })}
      <path d={path} fill="none" stroke={color} strokeWidth={1.75} strokeLinejoin="round" />
      {showDots && points.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r={2.5} fill={color} />)}
      {h && (
        <g>
          <line x1={h.p.x} x2={h.p.x} y1={pad.t} y2={H - pad.b} stroke="var(--muted)" strokeDasharray="3 3" />
          <circle cx={h.p.x} cy={h.p.y} r={4.5} fill={color} stroke="var(--bg)" strokeWidth={2} />
          <g transform={`translate(${Math.min(Math.max(h.p.x - 80, pad.l), W - pad.r - 160)},${pad.t + 4})`}>
            <rect width={160} height={44} rx={6} fill="var(--ink)" />
            <text x={10} y={18} fill="#fff" fontSize={12} fontWeight={600}>
              {fmtNum(h.d[metric])} {METRICS[metric].unit}
            </text>
            <text x={10} y={35} fill="#cbd5e1" fontSize={11}>
              {fmtBucket(h.d.timestamp, res)}
            </text>
          </g>
        </g>
      )}
    </svg>
  );
}

/* ---------- Style ---------- */

const css = `
.sd{--bg:#f6f8f9;--card:#fff;--ink:#12303a;--muted:#6b8089;--line:#e2e9ec;--accent:#0e7490;
  font-family:"Be Vietnam Pro","Segoe UI",system-ui,sans-serif;color:var(--ink);background:var(--bg);
  max-width:1480px;margin:0 auto;padding:32px 32px 64px;min-height:100vh}
.sd *{box-sizing:border-box}
.sd-head h1{font-size:28px;margin:0 0 4px;font-weight:700;letter-spacing:-.01em}
.sd-head{display:flex;align-items:center;gap:20px;margin-bottom:24px;flex-wrap:wrap}
.sd-head p{margin:0;color:var(--muted)}
.sd-logo{height:56px;width:auto;display:block}
.sd-filters{display:flex;flex-wrap:wrap;gap:14px;align-items:flex-end;background:var(--card);
  border:1px solid var(--line);border-radius:12px;padding:16px}
.sd-filters label{display:flex;flex-direction:column;gap:6px;font-size:13px;color:var(--muted)}
.sd-filters input{height:38px;padding:0 10px;border:1px solid var(--line);border-radius:8px;font:inherit;
  color:var(--ink);background:#fff}
.sd-filters input[type=number]{width:130px}
.sd-seg{display:inline-flex;flex-wrap:wrap;border:1px solid var(--line);border-radius:8px;overflow:hidden;background:#fff}
.sd-seg button{border:0;background:transparent;padding:0 14px;height:38px;font:inherit;cursor:pointer;color:var(--muted)}
.sd-seg button.on{background:var(--ink);color:#fff}
.sd-go{height:38px;padding:0 20px;border:0;border-radius:8px;background:var(--accent);color:#fff;
  font:inherit;font-weight:600;cursor:pointer;margin-left:auto}
.sd-go:disabled{opacity:.6;cursor:wait}
.sd-ghost{height:34px;padding:0 14px;border:1px solid var(--line);border-radius:8px;background:#fff;
  font:inherit;font-size:13px;cursor:pointer;color:var(--ink)}
.sd-ghost:disabled{opacity:.45;cursor:default}
.sd button:focus-visible,.sd input:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.sd-error{margin-top:16px;padding:12px 16px;border-radius:8px;background:#fef2f2;color:#991b1b;border:1px solid #fecaca}
.sd-warn{margin-top:16px;padding:12px 16px;border-radius:8px;background:#fffbeb;color:#92400e;border:1px solid #fde68a}
.sd-empty{margin-top:24px;color:var(--muted)}
.sd-debug{margin:12px 2px 0;font-size:12px;color:var(--muted);word-break:break-all}
.sd-debug code{background:#e8eef0;padding:1px 6px;border-radius:4px}
.sd-stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px;margin-top:20px}
.sd-stat{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px}
.sd-stat h3{margin:0;font-size:14px;color:var(--muted);font-weight:500}
.sd-stat .big{font-size:30px;font-weight:700;margin:4px 0 12px}
.sd-stat .big span{font-size:14px;font-weight:500;color:var(--muted)}
.sd-stat dl{display:flex;gap:24px;margin:0}
.sd-stat dt{font-size:12px;color:var(--muted)}
.sd-stat dd{margin:2px 0 0;font-weight:600}
.sd-chart,.sd-table{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px;margin-top:16px}
.sd-chart-head{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:12px}
.sd-chart-head h2{margin:0;font-size:16px}
.muted{color:var(--muted);font-size:13px}
.sd-svg{width:100%;height:auto;display:block}
.sd-svg .tick{font-size:11px;fill:var(--muted)}
.sd .scroll{overflow-x:auto}
.sd table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}
.sd th,.sd td{text-align:left;padding:9px 12px;border-bottom:1px solid var(--line);white-space:nowrap}
.sd th{font-size:13px;color:var(--muted);font-weight:500}
.sd-pager{display:flex;justify-content:center;align-items:center;gap:16px;margin-top:14px}
.sd-wells-wrap{margin-bottom:20px}
.sd-wells{display:grid;grid-template-columns:repeat(auto-fit,minmax(440px,1fr));gap:20px}
.sd-well{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:16px}
.sd-well h3{margin:0;font-size:16px}
.sd-svg .w-tank{fill:#fff;stroke:var(--muted);stroke-width:1.5}
.sd-svg .w-pipe{stroke:#94a3b8;stroke-width:4}
.sd-svg .w-box{fill:#fff;stroke:var(--muted);stroke-width:1}
.sd-svg .w-lab{font-size:11px;fill:var(--muted)}
.sd-svg .w-val{font-size:14px;font-weight:600;fill:var(--ink);text-anchor:middle}
`;