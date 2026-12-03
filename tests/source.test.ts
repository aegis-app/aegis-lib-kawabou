// ==========================================
// 🧪 テスト: 河川・ダムの取得層 (川の防災情報)
// ==========================================
// 📌 ハブの tests/ingest-sources.test.ts から河川分を分離したもの
// (熱中症分は aegis-lib-heat 側)。フィクスチャは変換テストと
// 同じ多摩川水系の実データを使う
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { KawabouMasterResolver, KawabouShardRotation, fetchRiverSnapshot } from "../src/source.js";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../tests/fixtures/kawabou/${name}`, import.meta.url), "utf-8"));
}

test("河川: 現在値がマスタ解決つきで変換され、水系単位の失敗は failures に残る", async () => {
  const fetchJson = async (url: string): Promise<unknown> => {
    if (url.includes("tmCrntTime")) return { crntObsTime: "2026/11/26 11:25" };
    if (url.includes("rsyslist")) return fixture("kawabou-tm-rsyslist-83030000.json");
    if (url.includes("idx/rsys/rsys")) return fixture("kawabou-rsys-83030000.json");
    if (url.includes("rvrlist")) return fixture("kawabou-rvrlist-83030001.json");
    throw new Error(`unexpected fetch: ${url}`);
  };
  const resolver = new KawabouMasterResolver({ fetchJson });
  resolver.loadRsysCodes([83030000]);
  const snapshot = await fetchRiverSnapshot({ resolver, fetchJson });
  assert.equal(snapshot.fetchedSystems, 1);
  assert.equal(snapshot.failures.length, 0);
  assert.ok(snapshot.riverDrafts.length + snapshot.damDrafts.length > 0);
  assert.ok(snapshot.damDrafts.every((d) => d.systemName === "多摩川"));

  const failing = await fetchRiverSnapshot({
    resolver,
    fetchJson: async (url) => {
      if (url.includes("rsyslist")) throw new Error("system down");
      return fetchJson(url);
    },
  });
  assert.equal(failing.fetchedSystems, 0);
  assert.equal(failing.failures.length, 1);
  assert.equal(failing.failures[0].rsysCode, 83030000);
});

test("河川: マスタ取得に失敗しても解決器は例外にせず、フォールバックで続ける", async () => {
  const resolver = new KawabouMasterResolver({
    fetchJson: async () => {
      throw new Error("master down");
    },
  });
  const idx = await resolver.ensureRsysIndex(83030000);
  assert.equal(idx.systemName, "");
  const master = await resolver.ensureRiverMaster(83030001);
  assert.equal(master.stg.size, 0);
});

test("河川: 現在値 JSON の構造が壊れた水系は取得完了に数えず failures に残る (判断記録 37)", async () => {
  const fetchJson = async (url: string): Promise<unknown> => {
    if (url.includes("tmCrntTime")) return { crntObsTime: "2026/11/26 11:25" };
    if (url.includes("rsyslist")) return { unexpected: true }; // rvrInfo 配列が無い
    throw new Error(`unexpected fetch: ${url}`);
  };
  const resolver = new KawabouMasterResolver({ fetchJson });
  resolver.loadRsysCodes([83030000]);
  const snapshot = await fetchRiverSnapshot({ resolver, fetchJson });
  assert.equal(snapshot.fetchedSystems, 0);
  assert.equal(snapshot.failures.length, 1);
  assert.equal(snapshot.failures[0].rsysCode, 83030000);
  assert.match(snapshot.failures[0].message, /rvrInfo/);
});

// ------------------------------------------
// 🔀 分割巡回のテスト (合成した複数水系で検証する)
// ------------------------------------------
// 📌 1水系 = 水位観測所1局の合成現在値を返す取得スタブ。水系別の
// 現在値リクエスト回数を数え、失敗させる水系を差し替えられる
function syntheticWorld(systemCount = 20) {
  const codes = Array.from({ length: systemCount }, (_, i) => 90000001 + i);
  const tmFetches = new Map<number, number>();
  const failing = new Set<number>();
  const fetchJson = async (url: string): Promise<unknown> => {
    if (url.includes("tmCrntTime")) return { crntObsTime: "2026/11/26 11:25" };
    const m = /rsyslist\/\d+\/\d+\/(\d+)\.json$/.exec(url);
    if (m) {
      const code = Number(m[1]);
      tmFetches.set(code, (tmFetches.get(code) ?? 0) + 1);
      if (failing.has(code)) throw new Error("system down");
      return {
        rvrInfo: [
          {
            rvrCd: code,
            tmList: {
              tmStg: [{ obsFcd: `${code}001`, stg: 1.5, stgCcd: 0, obsTime: "2026/11/26 11:20" }],
            },
          },
        ],
      };
    }
    if (url.includes("idx/rsys/rsys")) return {};
    if (url.includes("rvrlist")) return {};
    throw new Error(`unexpected fetch: ${url}`);
  };
  const totalTmFetches = (): number => [...tmFetches.values()].reduce((a, b) => a + b, 0);
  return { codes, tmFetches, failing, fetchJson, totalTmFetches };
}

test("分割巡回: 既定のシャード数は10で、コールドスタートの初回はシャード0だけを取得する", async () => {
  const world = syntheticWorld(20);
  const resolver = new KawabouMasterResolver({ fetchJson: world.fetchJson });
  resolver.loadRsysCodes(world.codes);
  const rotation = new KawabouShardRotation();
  assert.equal(rotation.shardCount, 10);

  const snapshot = await fetchRiverSnapshot({ resolver, rotation, fetchJson: world.fetchJson });
  // 20水系 ÷ 10シャード = 1シャード2水系。全件巡回 (20件) にはならない
  assert.equal(world.totalTmFetches(), 2);
  assert.equal(snapshot.shardIndex, 0);
  assert.equal(snapshot.shardCount, 10);
  assert.equal(snapshot.fetchedSystems, 2);
  assert.equal(snapshot.cachedSystems, 2);
  assert.equal(snapshot.riverDrafts.length, 2);
});

test("分割巡回: K 回の呼び出しで全水系をちょうど1回ずつ巡り、統合スナップショットが育つ", async () => {
  const world = syntheticWorld(20);
  const resolver = new KawabouMasterResolver({ fetchJson: world.fetchJson });
  resolver.loadRsysCodes(world.codes);
  const rotation = new KawabouShardRotation({ shardCount: 4 });

  const stationSystems = (snapshot: Awaited<ReturnType<typeof fetchRiverSnapshot>>): Set<string> =>
    new Set(snapshot.riverDrafts.map((d) => d.stationCode.slice(0, 8)));

  const first = await fetchRiverSnapshot({ resolver, rotation, fetchJson: world.fetchJson });
  assert.equal(first.shardIndex, 0);
  assert.equal(first.riverDrafts.length, 5); // 20 ÷ 4 = 5水系分
  const second = await fetchRiverSnapshot({ resolver, rotation, fetchJson: world.fetchJson });
  assert.equal(second.shardIndex, 1);
  // 🧩 別シャードの観測所が統合スナップショットに同居する
  assert.equal(second.riverDrafts.length, 10);
  assert.ok([...stationSystems(first)].every((s) => stationSystems(second).has(s)));

  await fetchRiverSnapshot({ resolver, rotation, fetchJson: world.fetchJson });
  const fourth = await fetchRiverSnapshot({ resolver, rotation, fetchJson: world.fetchJson });
  assert.equal(fourth.shardIndex, 3);
  assert.equal(fourth.cachedSystems, 20);
  assert.equal(fourth.riverDrafts.length, 20);
  // ✅ K 回で全水系をちょうど1回ずつ取得した (重複巡回なし)
  assert.equal(world.totalTmFetches(), 20);
  assert.ok([...world.tmFetches.values()].every((n) => n === 1));

  // 🔁 5回目はシャード0へ戻り、その5水系だけを再取得する
  const fifth = await fetchRiverSnapshot({ resolver, rotation, fetchJson: world.fetchJson });
  assert.equal(fifth.shardIndex, 0);
  assert.equal(world.totalTmFetches(), 25);
  assert.equal(fifth.riverDrafts.length, 20); // 統合は全水系のまま
});

test("分割巡回: シャード内の失敗は failures に残り、その水系は前回値で統合に残る", async () => {
  const world = syntheticWorld(4);
  const resolver = new KawabouMasterResolver({ fetchJson: world.fetchJson });
  resolver.loadRsysCodes(world.codes);
  const rotation = new KawabouShardRotation({ shardCount: 2 });

  // シャード0 = 位置0・2の水系 (90000001, 90000003) を先に取り込む
  const first = await fetchRiverSnapshot({ resolver, rotation, fetchJson: world.fetchJson });
  assert.equal(first.cachedSystems, 2);
  // シャード1を取り込み、カーソルをシャード0へ戻す
  await fetchRiverSnapshot({ resolver, rotation, fetchJson: world.fetchJson });

  // シャード0の再取得で 90000001 を失敗させる
  world.failing.add(90000001);
  const third = await fetchRiverSnapshot({ resolver, rotation, fetchJson: world.fetchJson });
  assert.equal(third.shardIndex, 0);
  assert.equal(third.fetchedSystems, 1); // 90000003 のみ成功
  assert.equal(third.failures.length, 1);
  assert.equal(third.failures[0].rsysCode, 90000001);
  // 📌 失敗した水系も前回値で統合スナップショットに残る (落ちない)
  assert.equal(third.cachedSystems, 4);
  assert.ok(third.riverDrafts.some((d) => d.stationCode.startsWith("90000001")));
});

test("分割巡回: rotation を保持しない呼び出しは毎回コールドスタート (シャード0のみ) になる", async () => {
  const world = syntheticWorld(20);
  const resolver = new KawabouMasterResolver({ fetchJson: world.fetchJson });
  resolver.loadRsysCodes(world.codes);
  const a = await fetchRiverSnapshot({ resolver, fetchJson: world.fetchJson, shardCount: 4 });
  const b = await fetchRiverSnapshot({ resolver, fetchJson: world.fetchJson, shardCount: 4 });
  assert.equal(a.shardIndex, 0);
  assert.equal(b.shardIndex, 0);
  assert.equal(b.cachedSystems, 5);
  assert.equal(world.totalTmFetches(), 10); // 同じシャード0を2回
});
