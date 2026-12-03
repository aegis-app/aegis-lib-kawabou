// ==========================================
// 🧪 テスト: 河川・ダムの取得層 (川の防災情報)
// ==========================================
// 📌 ハブの tests/ingest-sources.test.ts から河川分を分離したもの
// (熱中症分は aegis-lib-heat 側)。フィクスチャは変換テストと
// 同じ多摩川水系の実データを使う
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { KawabouMasterResolver, fetchRiverSnapshot } from "../src/source.js";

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
