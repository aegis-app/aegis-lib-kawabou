// ==========================================
// 🏞️ 河川・ダム観測値のイベント型
// ==========================================
// 📌 ハブの types.ts から分離 (国土交通省「川の防災情報」の
// river / dam 種別。単一ソースが両種別を出すため同居する。
// SPLIT-PLAN §2)。封筒 (A2sEventBase) は aegis-lib-core が正で、
// 本ファイルは河川・ダム固有の形だけを持つ
import type { A2sEventBase } from "aegis-lib-core";

// ------------------------------------------
// 🏞️ 河川観測値 (国土交通省「川の防災情報」テレメータ)
// ------------------------------------------
// 📌 同一視キーは "river:<metric>:<観測所コード (obsFcd)>"。スナップ
// ショット型: ストアは観測所ごとの最新値を保持して REST で参照できる
// ようにし、SSE へは levelState の遷移時だけ配信する (数値変化そのもの
// は配信しない。遷移の判定は取り込み側が担う)。
// ⚠️ 値は速報値 (未精査) であり、異常値を含み得る (提供側の前提)。
// 出典: 国土交通省 川の防災情報
export type RiverLevelState =
  | "平常"
  | "水防団待機水位超過"
  | "氾濫注意水位超過"
  | "避難判断水位超過"
  | "氾濫危険水位超過"
  | "氾濫発生水位超過"
  | "欠測";

export interface RiverEvent extends A2sEventBase {
  kind: "river";
  // 📌 観測種別: "level" = 水位観測所 / "rain" = 雨量観測所
  metric: "level" | "rain";
  // 📍 観測所コード (川の防災情報の obsFcd、13桁)
  stationCode: string;
  // 📍 観測所名 (観測所マスタから解決。解決できなければ「観測所 <コード>」)
  stationName: string;
  // 🏞️ 河川名
  riverName: string;
  // 🏞️ 水系名
  systemName: string;
  // 📍 観測所の座標 (10進数)。観測所マスタから解決する。ただし川の
  // 防災情報の JSON (rvrlist / rsyslist) は座標フィールドを一切
  // 持たない (2026-11-30 に実データで確認) ため、現行の上流では
  // 常に null。マスタ行が座標を持つようになればそのまま運ばれる
  // (判断記録 15)
  lat: number | null;
  lon: number | null;
  // 🌊 現在値: 水位は水位 (m、テレメータ stg)、雨量は時間雨量 (mm、
  // テレメータ rnHr)。欠測時は null
  value: number | null;
  // 🌧️ 10分雨量 (mm)。雨量観測所のみが持ち、水位観測所では null
  rain10m: number | null;
  // 🕐 観測時刻 (原表記 "2026/11/26 11:20")
  observedAt: string;
  // 🕐 代表時刻 (= observedAt)
  time: string;
  // 📌 基準水位との比較状態。水位はテレメータの超過レベルコードと
  // 欠測コードから導く。雨量には基準水位の概念が無いため、欠測で
  // なければ「平常」として扱う
  levelState: RiverLevelState;
  // 📌 状態の数値化: 平常=0 / 水防団待機=1 / 氾濫注意=2 / 避難判断=3 /
  // 氾濫危険=4 / 氾濫発生=5 / 欠測=-1 (不明として扱う)
  stateSeverity: number;
  // 📏 基準水位 (m、水位観測所のみ。観測所マスタの rsrvStg / warnStg /
  // spclWarnStg / dngStg / fldStg)。設定が無い・マスタ未解決の観測所
  // では null。雨量観測所ではすべて null
  thresholds: {
    standby: number | null;
    caution: number | null;
    refuge: number | null;
    danger: number | null;
    flood: number | null;
  };
}

export type RiverDraft = Omit<RiverEvent, "id" | "source" | "sources" | "receivedAt" | "updatedAt">;

// ------------------------------------------
// 🏞️ ダム諸量 (国土交通省「川の防災情報」テレメータ)
// ------------------------------------------
// 📌 同一視キーは "dam:<ダムコード (obsFcd)>"。河川観測値と同じスナップ
// ショット型で、SSE へは放流の開始/停止 (discharging の遷移) のとき
// だけ配信する。貯水率や放流量の増減そのものは配信しない。
// ⚠️ 値は速報値 (未精査)。出典: 国土交通省 川の防災情報
export interface DamEvent extends A2sEventBase {
  kind: "dam";
  // 📍 ダムコード (川の防災情報の obsFcd、13桁)
  damCode: string;
  // 📍 ダム名 (観測所マスタから解決。解決できなければ「ダム <コード>」)
  name: string;
  // 🏞️ 河川名
  riverName: string;
  // 🏞️ 水系名
  systemName: string;
  // 📍 ダムの座標 (10進数)。river と同じく観測所マスタから解決し、
  // 現行の川の防災情報 JSON に座標が無いため常に null (判断記録 15)
  lat: number | null;
  lon: number | null;
  // 🌊 貯水位 (m、テレメータ storLvl)。欠測時は null
  storageLevel: number | null;
  // 🌊 貯水率 (%)。有効容量貯水率 (storPcntEff) を優先し、取れなければ
  // 利水容量貯水率 (storPcntIrr) で代替する。欠測時は null
  storageRate: number | null;
  // 🌊 全流入量 (m³/s、テレメータ allSink)。欠測時は null
  inflow: number | null;
  // 🌊 全放流量 (m³/s、テレメータ allDisch)。欠測時は null
  outflow: number | null;
  // 📌 放流中かどうか (放流量が欠測でなく 0 より大きい)。放流の開始/
  // 停止の遷移判定に使う
  discharging: boolean;
  // 🕐 観測時刻 (原表記 "2026/11/26 11:10")
  observedAt: string;
  // 🕐 代表時刻 (= observedAt)
  time: string;
}

export type DamDraft = Omit<DamEvent, "id" | "source" | "sources" | "receivedAt" | "updatedAt">;
