// ==========================================
// 🧪 テスト: 河川観測値・ダムの変換 (川の防災情報)
// ==========================================
// 📌 フィクスチャは 2026-11-26 11:20 時点の実データ (多摩川水系):
// - kawabou-rsys-83030000.json: 水系インデックス (水系名・河川名)
// - kawabou-rvrlist-83030001.json: 多摩川 (河川コード 83030001) の観測所マスタ
// - kawabou-tm-rsyslist-83030000.json: 水系全体の現在値 (tmStg/tmRn/tmDam)
// 📌 変換は純粋関数のため時計固定は不要
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  convertRsysTmList,
  kawabouDatePath,
  levelStateFromTm,
  parseRsysIndex,
  parseRvrMaster,
} from "../src/convert.js";
import type { DamDraft, RiverDraft } from "../src/types.js";

function fixture(name: string): unknown {
  return JSON.parse(readFileSync(new URL(`../../tests/fixtures/kawabou/${name}`, import.meta.url), "utf-8"));
}

function tamaDrafts(): { riverDrafts: RiverDraft[]; damDrafts: DamDraft[] } {
  const idx = parseRsysIndex(fixture("kawabou-rsys-83030000.json"));
  const masters = new Map([[83030001, parseRvrMaster(fixture("kawabou-rvrlist-83030001.json"))]]);
  return convertRsysTmList(fixture("kawabou-tm-rsyslist-83030000.json"), {
    systemName: idx.systemName,
    riverNames: idx.riverNames,
    masters,
  });
}

describe("date path", () => {
  test("builds the rsyslist date path from the current observation time (10-minute floor)", () => {
    assert.equal(kawabouDatePath("2026/11/26 11:25"), "20261126/1120/");
    assert.equal(kawabouDatePath("2026/11/26 11:20"), "20261126/1120/");
    assert.equal(kawabouDatePath("2026/11/26 00:09"), "20261126/0000/");
    assert.throws(() => kawabouDatePath("不明"));
  });
});

describe("level state derivation", () => {
  test("derives the state from the exceedance and missing codes", () => {
    assert.deepEqual(levelStateFromTm({ stgCcd: 0, stgOvlvl: 0 }), { levelState: "平常", stateSeverity: 0 });
    assert.deepEqual(levelStateFromTm({ stgCcd: 0, stgOvlvl: 10 }), { levelState: "水防団待機水位超過", stateSeverity: 1 });
    assert.deepEqual(levelStateFromTm({ stgCcd: 0, stgOvlvl: 30 }), { levelState: "氾濫注意水位超過", stateSeverity: 2 });
    assert.deepEqual(levelStateFromTm({ stgCcd: 0, stgOvlvl: 60 }), { levelState: "避難判断水位超過", stateSeverity: 3 });
    assert.deepEqual(levelStateFromTm({ stgCcd: 0, stgOvlvl: 80 }), { levelState: "氾濫危険水位超過", stateSeverity: 4 });
    assert.deepEqual(levelStateFromTm({ stgCcd: 0, stgOvlvl: 90 }), { levelState: "氾濫発生水位超過", stateSeverity: 5 });
    // 📌 欠測コード (128以上) が立っていれば超過コードより欠測を優先する
    assert.deepEqual(levelStateFromTm({ stgCcd: 140, stgOvlvl: 90 }), { levelState: "欠測", stateSeverity: -1 });
    assert.deepEqual(levelStateFromTm({ stgCcd: null, stgOvlvl: 0 }), { levelState: "欠測", stateSeverity: -1 });
  });
});

describe("station master", () => {
  test("extracts thresholds from the river master (Tama river, Chofu bridge)", () => {
    const master = parseRvrMaster(fixture("kawabou-rvrlist-83030001.json"));
    const chofu = master.stg.get("2132000400004");
    assert.equal(chofu?.name, "調布橋");
    assert.deepEqual(chofu?.thresholds, {
      standby: 0.2,
      caution: 1,
      refuge: 1.2,
      danger: 1.6,
      flood: 3.3,
    });
    assert.equal(master.dam.get("0332900700101")?.name, "白丸調整池");
    assert.equal(master.rn.size, 14);
  });

  test("the real rvrlist carries no coordinates, so master coordinates stay null", () => {
    // 📌 2026-11-30 に実データでも確認: rvrlist の行に座標フィールド
    // は無い。座標が捏造されず null のままであることを固定する
    const master = parseRvrMaster(fixture("kawabou-rvrlist-83030001.json"));
    const chofu = master.stg.get("2132000400004");
    assert.equal(chofu?.lat, null);
    assert.equal(chofu?.lon, null);
    const { riverDrafts, damDrafts } = tamaDrafts();
    assert.ok(riverDrafts.every((d) => d.lat === null && d.lon === null));
    assert.ok(damDrafts.every((d) => d.lat === null && d.lon === null));
  });

  test("coordinates present on master rows are carried onto river and dam drafts", () => {
    // 📌 上流が行に座標を持つようになった場合の運搬を、座標つきの
    // マスタ行フィクスチャで検証する (現行の実データには無い)
    const master = parseRvrMaster({
      obsList: {
        obsStg: [{ obsFcd: "1001", obsNm: "座標つき水位局", lat: 35.65, lon: 139.54 }],
        obsRn: [{ obsFcd: "1002", obsNm: "座標つき雨量局", latitude: "35.66", longitude: "139.55" }],
        obsDam: [{ obsFcd: "1003", obsNm: "座標つきダム", obsLat: 35.67, obsLon: 139.56 }],
      },
    });
    assert.equal(master.stg.get("1001")?.lat, 35.65);
    assert.equal(master.rn.get("1002")?.lon, 139.55); // 文字列の数値も読む
    assert.equal(master.dam.get("1003")?.lat, 35.67);
    const masters = new Map([[83030001, master]]);
    const { riverDrafts, damDrafts } = convertRsysTmList(
      {
        rvrInfo: [
          {
            rvrCd: 83030001,
            tmList: {
              tmStg: [{ obsFcd: "1001", stg: 1.2, stgCcd: 0, stgOvlvl: 0, obsTime: "2026/11/30 12:00" }],
              tmRn: [{ obsFcd: "1002", rnHr: 3, rnHrCcd: 0, obsTime: "2026/11/30 12:00" }],
              tmDam: [{ obsFcd: "1003", allDisch: 0, allDischCcd: 0, obsTime: "2026/11/30 12:00" }],
            },
          },
        ],
      },
      { systemName: "テスト水系", riverNames: new Map([[83030001, "テスト川"]]), masters },
    );
    assert.equal(riverDrafts.find((d) => d.metric === "level")?.lat, 35.65);
    assert.equal(riverDrafts.find((d) => d.metric === "rain")?.lon, 139.55);
    assert.equal(damDrafts[0]?.lat, 35.67);
    assert.equal(damDrafts[0]?.lon, 139.56);
  });

  test("out-of-range master coordinates are dropped to null", () => {
    const master = parseRvrMaster({
      obsList: { obsStg: [{ obsFcd: "1001", obsNm: "範囲外局", lat: 123.4, lon: 139.5 }] },
    });
    assert.equal(master.stg.get("1001")?.lat, null);
    assert.equal(master.stg.get("1001")?.lon, null);
  });
});

describe("current values conversion", () => {
  test("converts a whole river system into level / rain / dam drafts (real fixture)", () => {
    const { riverDrafts, damDrafts } = tamaDrafts();
    // 🌊 水位: 調布橋 (マスタ解決済み)
    const chofu = riverDrafts.find((d) => d.stationCode === "2132000400004");
    assert.ok(chofu);
    assert.equal(chofu.key, "river:level:2132000400004");
    assert.equal(chofu.metric, "level");
    assert.equal(chofu.stationName, "調布橋");
    assert.equal(chofu.riverName, "多摩川");
    assert.equal(chofu.systemName, "多摩川");
    assert.equal(chofu.value, -2.78);
    assert.equal(chofu.observedAt, "2026/11/26 11:20");
    assert.equal(chofu.levelState, "平常");
    assert.equal(chofu.stateSeverity, 0);
    assert.equal(chofu.thresholds.danger, 1.6);
    // 📌 欠測局 (stgCcd=190、値は 0 のプレースホルダ) は値を null にし、欠測として扱う
    const missing = riverDrafts.find((d) => d.stationCode === "2132000400091");
    assert.ok(missing);
    assert.equal(missing.value, null);
    assert.equal(missing.levelState, "欠測");
    assert.equal(missing.stateSeverity, -1);
    // 🌧️ 雨量: 多摩川の雨量観測所は14局、現在値は時間雨量が代表値
    const rains = riverDrafts.filter((d) => d.metric === "rain" && d.riverName === "多摩川");
    assert.equal(rains.length, 14);
    assert.ok(rains.every((d) => d.key.startsWith("river:rain:") && d.levelState === "平常"));
    // 🏞️ ダム: 白丸調整池は全項目が欠測コードのため null になり、放流中にならない
    const shiromaru = damDrafts.find((d) => d.damCode === "0332900700101");
    assert.ok(shiromaru);
    assert.equal(shiromaru.key, "dam:0332900700101");
    assert.equal(shiromaru.name, "白丸調整池");
    assert.equal(shiromaru.storageLevel, null);
    assert.equal(shiromaru.outflow, null);
    assert.equal(shiromaru.discharging, false);
    // 🏞️ ダム: 管内河川のダム (マスタ未解決) はコード由来の名前で落とさず取り込み、
    // 貯水率は有効容量が欠測のため利水容量で代替される
    const ogouchi = damDrafts.find((d) => d.damCode === "2137700700001");
    assert.ok(ogouchi);
    assert.equal(ogouchi.name, "ダム 2137700700001");
    assert.equal(ogouchi.storageLevel, 511.39);
    assert.equal(ogouchi.storageRate, 68.7);
    assert.equal(ogouchi.inflow, 4.01);
    assert.equal(ogouchi.outflow, 4.01);
    assert.equal(ogouchi.discharging, true);
  });
});
