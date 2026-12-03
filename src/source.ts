// ==========================================
// 🏞️ 国土交通省「川の防災情報」観測値 (水位・雨量・ダム) の取り込み
// ==========================================
// 📌 川の防災情報 (https://www.river.go.jp/) のサイト内部 JSON を使う。
// 公式 API ではないため、過剰なポーリングをしない。値は速報値
// (未精査) で異常値を含み得る。出典: 国土交通省 川の防災情報。
// 変換は convert.ts が担い、本ファイルはマスタ類のキャッシュ
// (状態持ちの解決器) と分割巡回の取得を行う。
// 🔀 分割巡回 (v0.2.0〜): 従来の全水系一括巡回 (約1,665水系・
// 1サイクルあたり同数のリクエスト) は上流 API の無応答化を招き、
// ハブ側の河川取り込みが無効化された (ハブ判断記録 2)。その恒久
// 対策として、水系一覧を K 分割し、呼び出しごとに1シャードだけを
// 取得して残りはキャッシュの前回値を返す方式へ改めた。利用側は
// 巡回間隔を短く (例: 60秒) し、各水系が約10分に1回は新しくなる
// ように保つ (詳細は DESIGN.md)。
// ⚠️ ハブ側の河川取り込みは現行本番で無効化中 (A2S_RIVER_INTERVAL_MS=0)。
// 本パッケージは巡回の仕組みだけを持ち、有効化の判断は利用側に残る。
import { describeError, fetchJson, logWarn, numOrNull, sleepMs } from "aegis-lib-core";
import {
  KAWABOU_PREF_CODES,
  buildPrefRsysIndexUrl,
  buildRsysIndexUrl,
  buildRsysTmListUrl,
  buildRvrMasterUrl,
  buildTmCrntTimeUrl,
  convertRsysTmList,
  kawabouDatePath,
  parseRsysIndex,
  parseRvrMaster,
  type RiverMaster,
} from "./convert.js";
import type { DamDraft, RiverDraft } from "./types.js";

// ------------------------------------------
// 🔄 共通の取得ヘルパー (User-Agent + 15秒タイムアウト)
// ------------------------------------------
// 🌐 JSON の取得は共有基盤 (aegis-lib-core) の fetchJson を使う
// (User-Agent + 15秒タイムアウト。エラーメッセージの名乗りは
// 「川の防災情報」で従来どおり)
const fetchJsonDefault = (url: string): Promise<unknown> =>
  fetchJson(url, { label: "川の防災情報" });

// 🔄 マスタ類 (水系一覧・河川一覧・観測所マスタ) の再取得間隔。
// 観測所の新設・改称は稀なため日次で十分 (area.json と同じ考え方)
const MASTER_REFRESH_MS = 24 * 60 * 60 * 1000;

// ------------------------------------------
// 📍 マスタ類のキャッシュ (日次更新)
// ------------------------------------------
// 📌 水系一覧・水系インデックス・観測所マスタは変化が稀なため日次で
// キャッシュする。取得に失敗した場合は例外にせずキャッシュ (無ければ
// 空) の結果を返し、観測値の取り込み自体は続ける
// (名前はフォールバック表示になる)。ただし失敗は WARN ログに残す
// (判断記録 37)。失敗分はキャッシュ時刻を進めないため、次回
// ポーリングで再試行される
export class KawabouMasterResolver {
  // 🏞️ 全国の水系コード一覧とその取得時刻
  private rsysCodes: number[] = [];
  private rsysCodesAt = 0;
  // 🏞️ 水系コード → 水系インデックス (水系名・河川名) のキャッシュ
  private rsysIndex = new Map<number, { at: number; value: ReturnType<typeof parseRsysIndex> }>();
  // 📍 河川コード → 観測所マスタのキャッシュ
  private riverMasters = new Map<number, { at: number; value: RiverMaster }>();
  private readonly ttlMs: number;
  private readonly fetchJson: (url: string) => Promise<unknown>;

  constructor(options: { ttlMs?: number; fetchJson?: (url: string) => Promise<unknown> } = {}) {
    this.ttlMs = options.ttlMs ?? MASTER_REFRESH_MS;
    this.fetchJson = options.fetchJson ?? fetchJsonDefault;
  }

  // 📥 テスト用: 水系コード一覧を直接差し替える
  loadRsysCodes(codes: number[]): void {
    this.rsysCodes = [...codes];
    this.rsysCodesAt = Date.now();
  }

  // 📥 テスト用: 水系インデックスと観測所マスタを直接差し替える
  loadRsysIndex(rsysCode: number, data: unknown): void {
    this.rsysIndex.set(rsysCode, { at: Date.now(), value: parseRsysIndex(data) });
  }
  loadRiverMaster(riverCode: number, data: unknown): void {
    this.riverMasters.set(riverCode, { at: Date.now(), value: parseRvrMaster(data) });
  }

  // 🏞️ 全国の水系コード一覧 (都道府県別インデックスを集約し重複排除)
  async ensureRsysCodes(concurrency = 8): Promise<number[]> {
    if (this.rsysCodes.length > 0 && Date.now() - this.rsysCodesAt < this.ttlMs) return this.rsysCodes;
    const found = new Set<number>();
    let failures = 0;
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < KAWABOU_PREF_CODES.length) {
        const pref = KAWABOU_PREF_CODES[next++];
        try {
          const data = await this.fetchJson(buildPrefRsysIndexUrl(pref));
          const list = (data as Record<string, any>)?.rsysInfo;
          // 🛡️ rsysInfo が配列でない応答は形式変更として失敗に数える
          // (判断記録 37。その県の水系を無言で落とさないため)
          if (!Array.isArray(list)) {
            failures += 1;
            continue;
          }
          for (const r of list) {
            const cd = numOrNull(r?.rsysCd);
            if (cd !== null) found.add(cd);
          }
        } catch {
          // ⚠️ 1県の失敗で全体を止めない (その県の水系は次回再試行する)
          failures += 1;
        }
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(concurrency, KAWABOU_PREF_CODES.length) }, () => worker()),
    );
    if (failures > 0) {
      logWarn(
        `川の防災情報: 水系一覧の取得で ${failures} 県分が失敗しました (取れた分で巡回し、失敗分は次回再試行します)`,
        "kawabou",
      );
    }
    if (found.size > 0) {
      this.rsysCodes = [...found].sort((a, b) => a - b);
      this.rsysCodesAt = Date.now();
    }
    return this.rsysCodes;
  }

  // 🏞️ 水系インデックス (水系名・河川名) を引く。失敗時はキャッシュ
  // (無ければ空) へフォールバックするが、無言にはしない (判断記録 37)
  async ensureRsysIndex(rsysCode: number): Promise<ReturnType<typeof parseRsysIndex>> {
    const cached = this.rsysIndex.get(rsysCode);
    if (cached && Date.now() - cached.at < this.ttlMs) return cached.value;
    try {
      const value = parseRsysIndex(await this.fetchJson(buildRsysIndexUrl(rsysCode)));
      this.rsysIndex.set(rsysCode, { at: Date.now(), value });
      return value;
    } catch (err) {
      logWarn(
        `川の防災情報: 水系インデックス (水系 ${rsysCode}) の取得に失敗しました (${cached ? "キャッシュ" : "空"}へフォールバックします): ${describeError(err)}`,
        "kawabou",
      );
      return cached?.value ?? { systemName: "", riverNames: new Map() };
    }
  }

  // 📍 観測所マスタ (河川別) を引く。失敗時はキャッシュ (無ければ空)
  // へフォールバックするが、無言にはしない (判断記録 37)
  async ensureRiverMaster(riverCode: number): Promise<RiverMaster> {
    const cached = this.riverMasters.get(riverCode);
    if (cached && Date.now() - cached.at < this.ttlMs) return cached.value;
    try {
      const value = parseRvrMaster(await this.fetchJson(buildRvrMasterUrl(riverCode)));
      this.riverMasters.set(riverCode, { at: Date.now(), value });
      return value;
    } catch (err) {
      logWarn(
        `川の防災情報: 観測所マスタ (河川 ${riverCode}) の取得に失敗しました (${cached ? "キャッシュ" : "空"}へフォールバックします): ${describeError(err)}`,
        "kawabou",
      );
      return cached?.value ?? { stg: new Map(), rn: new Map(), dam: new Map() };
    }
  }
}

// ------------------------------------------
// 🔀 分割巡回の状態 (シャード回転カーソル + 水系ごとの下書きキャッシュ)
// ------------------------------------------
// 📌 保持役は利用側: KawabouMasterResolver と同じく、ポーリングを
// またいで同じインスタンスを使い回すことで回転が進み、キャッシュが
// 育つ。インスタンスを毎回作り直すと常にコールドスタート (シャード0
// のみ取得) になる
export class KawabouShardRotation {
  // 🔀 シャード数 (水系一覧を何分割するか)
  readonly shardCount: number;
  // 🔁 次に取得するシャードの番号
  private cursor = 0;
  // 📦 水系コード → その水系の最新の下書き (取得成功のたびに置き換え。
  // 失敗した水系は前回分が残り、統合スナップショットから落ちない)
  private cache = new Map<number, { riverDrafts: RiverDraft[]; damDrafts: DamDraft[] }>();

  constructor(options: { shardCount?: number } = {}) {
    this.shardCount = Math.max(1, Math.trunc(options.shardCount ?? 10));
  }

  // 🎯 今回の呼び出しで取得する水系を決め、カーソルを1つ進める。
  // 割り当ては水系コード昇順の位置によるラウンドロビン
  // (位置 % シャード数 == シャード番号) で、シャード間の件数差は
  // 最大1件に収まる。マスタ一覧から消えた水系はキャッシュからも
  // 落とす (統合スナップショットを現行マスタに忠実に保つため。
  // 一覧へ戻れば、その水系のシャードの順番で再取得される)
  takeShard(rsysCodes: number[]): { shardIndex: number; targets: number[] } {
    const alive = new Set(rsysCodes);
    for (const code of [...this.cache.keys()]) {
      if (!alive.has(code)) this.cache.delete(code);
    }
    const shardIndex = this.cursor;
    this.cursor = (this.cursor + 1) % this.shardCount;
    const targets = rsysCodes.filter((_, i) => i % this.shardCount === shardIndex);
    return { shardIndex, targets };
  }

  // 📥 取得に成功した水系の下書きでキャッシュを置き換える
  store(rsysCode: number, drafts: { riverDrafts: RiverDraft[]; damDrafts: DamDraft[] }): void {
    this.cache.set(rsysCode, {
      riverDrafts: [...drafts.riverDrafts],
      damDrafts: [...drafts.damDrafts],
    });
  }

  // 📦 キャッシュ全体を水系コード昇順に統合したスナップショット。
  // cachedSystems は統合に含まれる水系の数 (= 充足度)
  buildSnapshot(): { riverDrafts: RiverDraft[]; damDrafts: DamDraft[]; cachedSystems: number } {
    const riverDrafts: RiverDraft[] = [];
    const damDrafts: DamDraft[] = [];
    for (const code of [...this.cache.keys()].sort((a, b) => a - b)) {
      const entry = this.cache.get(code)!;
      riverDrafts.push(...entry.riverDrafts);
      damDrafts.push(...entry.damDrafts);
    }
    return { riverDrafts, damDrafts, cachedSystems: this.cache.size };
  }
}

// ------------------------------------------
// 🏞️ 全国の現在値の取得 (水系単位の部分成功を許す)
// ------------------------------------------
// 📦 河川スナップショット (利用側が遷移判定つきでストアへ流す形)
export interface RiverSnapshot {
  // 📥 統合スナップショットの河川観測値の下書き (水位・雨量)。
  // 今回取得したシャード分は最新値、それ以外はキャッシュの前回値
  riverDrafts: RiverDraft[];
  // 📥 統合スナップショットのダムの下書き
  damDrafts: DamDraft[];
  // ✅ 今回の呼び出しで現在値の取得に成功した水系の数
  // (シャード内の成功数。統合全体の水系数ではない)
  fetchedSystems: number;
  // ❌ 今回の呼び出しで取得に失敗した水系と理由 (その水系は
  // キャッシュの前回状態を保持する)
  failures: { rsysCode: number; message: string }[];
  // 🔀 今回取得したシャードの番号 (0 〜 shardCount-1)
  shardIndex: number;
  // 🔀 シャード数
  shardCount: number;
  // 📦 統合スナップショットに含まれる水系の数 (充足度)
  cachedSystems: number;
}

// 📦 河川取得のオプション
export interface RiverFetchOptions {
  // 🔄 同時取得数の上限 (シャード内でも一斉に叩かないための抑制)
  concurrency?: number;
  // ⏱️ 1水系の処理ごとに空ける間隔 (ms)。巡回の CPU を時間方向へ
  // 分散するための速度制限 (既定0 = 制限なし)
  systemDelayMs?: number;
  // 📍 マスタ解決器 (利用側が保持するものを共有する)
  resolver?: KawabouMasterResolver;
  // 🔀 分割巡回の状態 (利用側が保持するものを共有する)
  rotation?: KawabouShardRotation;
  // 🔀 シャード数 (rotation を渡さない場合に暗黙生成される
  // KawabouShardRotation へ適用される。rotation 優先)
  shardCount?: number;
  // 🧪 取得関数の差し替え口 (テスト用)
  fetchJson?: (url: string) => Promise<unknown>;
}

// 🏞️ 現在観測時刻 → 水系一覧 → 今回のシャードの水系だけ現在値を
// 取得し、観測所マスタで名前・基準水位を補って下書きへ変換する。
// 戻り値はキャッシュと統合した全水系分のスナップショット (今回の
// シャードは最新値、それ以外は前回値)。1水系の失敗はその水系
// だけを failures に記録し、全体は止めない
export async function fetchRiverSnapshot(options: RiverFetchOptions = {}): Promise<RiverSnapshot> {
  const fetchJson = options.fetchJson ?? fetchJsonDefault;
  const resolver = options.resolver ?? new KawabouMasterResolver({ fetchJson });
  const rotation = options.rotation ?? new KawabouShardRotation({ shardCount: options.shardCount });
  const concurrency = Math.max(1, Math.trunc(options.concurrency ?? 8));
  const systemDelayMs = Math.max(0, Math.trunc(options.systemDelayMs ?? 0));

  const crnt = (await fetchJson(buildTmCrntTimeUrl())) as Record<string, any>;
  const datePath = kawabouDatePath(typeof crnt?.crntObsTime === "string" ? crnt.crntObsTime : "");
  const rsysCodes = await resolver.ensureRsysCodes(concurrency);
  if (rsysCodes.length === 0) throw new Error("水系一覧を取得できませんでした");

  // 🔀 今回のシャードを確定する (カーソルが進み、キャッシュの
  // 掃除もここで行われる)
  const { shardIndex, targets } = rotation.takeShard(rsysCodes);

  const failures: { rsysCode: number; message: string }[] = [];
  let fetchedSystems = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < targets.length) {
      const rsysCode = targets[next++];
      try {
        const tm = await fetchJson(buildRsysTmListUrl(datePath, rsysCode));
        // 🛡️ 構造の番人 (判断記録 37): 現在値 JSON に rvrInfo 配列が
        // 無い場合は形式変更としてその水系を失敗に数える (取得完了
        // 扱いで fetchedSystems に数え、遷移を取りこぼしたまま成功
        // 表示にしないため)
        if (!tm || typeof tm !== "object" || !Array.isArray((tm as Record<string, any>).rvrInfo)) {
          throw new Error("現在値 JSON に rvrInfo 配列がありません (形式変更の疑い)");
        }
        const idx = await resolver.ensureRsysIndex(rsysCode);
        // 📍 現在値に現れた河川のマスタだけを引く (マスタが無い河川は
        // フォールバック名で取り込むため、失敗してもここでは落とさない)
        const masters = new Map<number, RiverMaster>();
        const rvrInfo = (tm as Record<string, any>)?.rvrInfo;
        if (Array.isArray(rvrInfo)) {
          for (const r of rvrInfo) {
            const cd = numOrNull(r?.rvrCd);
            if (cd !== null && !masters.has(cd)) masters.set(cd, await resolver.ensureRiverMaster(cd));
          }
        }
        const converted = convertRsysTmList(tm, {
          systemName: idx.systemName,
          riverNames: idx.riverNames,
          masters,
        });
        // 📥 成功した水系はキャッシュを最新の下書きへ置き換える
        // (失敗した水系は store されず前回分が残る)
        rotation.store(rsysCode, converted);
        fetchedSystems += 1;
      } catch (err) {
        failures.push({
          rsysCode,
          message: err instanceof Error ? err.message : String(err),
        });
      }
      // ⏱️ 速度制限: 1水系ごとに間隔を空け、巡回の負荷を時間方向へ
      // 分散する (小さなサーバーでイベントループを塞がないための対処)
      if (systemDelayMs > 0 && next < targets.length) {
        await sleepMs(systemDelayMs);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, targets.length) }, () => worker()));
  // 📦 統合スナップショットとして返す (今回のシャードは最新値、
  // それ以外はキャッシュの前回値)
  const merged = rotation.buildSnapshot();
  return {
    riverDrafts: merged.riverDrafts,
    damDrafts: merged.damDrafts,
    fetchedSystems,
    failures,
    shardIndex,
    shardCount: rotation.shardCount,
    cachedSystems: merged.cachedSystems,
  };
}
