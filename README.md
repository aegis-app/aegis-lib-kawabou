# aegis-lib-kawabou

河川・ダム観測値 (国土交通省「川の防災情報」) の取り込みライブラリ。
Aegis ハブ (aegis-alert-system) の `src/sources/kawabou.ts` /
`src/convert/kawabou.ts` から分離した種別ライブラリ (river / dam の
2種別は単一ソースが両方を出すため同居する。SPLIT-PLAN §2)。

- 変換 (`convert`): 川の防災情報のサイト内部 JSON を構造化データへ
  - URL ビルダーと都道府県コード表、現在観測時刻 → 日付パス変換
  - 観測所マスタ (rvrlist) の解釈: 基準水位 (水防団待機 / 氾濫注意 /
    避難判断 / 氾濫危険 / 氾濫発生) と座標 (現行の上流には無く常に null)
  - 水位の状態導出: 欠測コード (128以上) と超過レベルコードから
    `平常` 〜 `氾濫発生水位超過` / `欠測` を判定。欠測局の値
    プレースホルダは採用しない
  - 現在値 (rsyslist) を水位・雨量・ダムの下書きへ変換。マスタ
    未解決の観測所はフォールバック名で落とさず取り込む
- 巡回 (`source`): `fetchRiverSnapshot()` が水系を分割巡回し、
  河川・ダムの下書きと、水系単位の成功/失敗を返す
  - 分割巡回 (v0.2.0〜): 水系一覧を K 分割 (既定10) し、
    呼び出しごとに1シャードだけを取得、残りは
    `KawabouShardRotation` のキャッシュの前回値で返す。
    戻り値は常に全水系分の統合スナップショット。全水系
    一括巡回が上流 API の負荷になった経緯と恒久対策の
    設計は DESIGN.md 参照
  - マスタ類は `KawabouMasterResolver` が日次キャッシュし、取得
    失敗時はキャッシュ (無ければ空) へフォールバックして WARN
    ログを残す (無言で落とさない。判断記録 37)
  - 現在値 JSON に `rvrInfo` 配列が無い水系は形式変更として
    失敗に数え、取得完了扱いにしない (判断記録 37)
- 型 (`types`): `RiverEvent` / `RiverDraft` / `DamEvent` /
  `DamDraft` / `RiverLevelState`
  (封筒 `A2sEventBase` は aegis-lib-core が正)

依存: `aegis-lib-core` (ログ・JSON 取得・数値解釈・封筒型)

Python 版: 兄弟リポジトリ `aegis-lib-kawabou-py` (同じフィクスチャを
契約として、出力の一致を契約テストで固定している。二言語方針は
`https://github.com/aegis-app/aegis-lib-core/blob/main/SPLIT-PLAN.md` 参照)

## 使い方

```ts
import { KawabouMasterResolver, KawabouShardRotation, fetchRiverSnapshot } from "aegis-lib-kawabou";

const resolver = new KawabouMasterResolver();
const rotation = new KawabouShardRotation(); // 既定 K=10
// 60秒ごとに呼ぶと、各水系は約10分に1回新しくなる (元データの
// 10分粒度と整合)。resolver と rotation は保持して使い回すこと
// (使い回さないと回転が進まず、毎回シャード0だけになる)
const snapshot = await fetchRiverSnapshot({ resolver, rotation });
for (const draft of snapshot.riverDrafts) {
  console.log(draft.stationName, draft.value, draft.levelState);
}
for (const dam of snapshot.damDrafts) {
  console.log(dam.name, dam.storageRate, dam.discharging);
}
```

```python
# Python 版 (aegis-lib-kawabou-py)
from aegis_lib_kawabou import KawabouMasterResolver, KawabouShardRotation, fetch_river_snapshot

resolver = KawabouMasterResolver()
rotation = KawabouShardRotation()
snapshot = fetch_river_snapshot(resolver=resolver, rotation=rotation)
for draft in snapshot.river_drafts:
    print(draft.station_name, draft.value, draft.level_state)
```

## テスト

```sh
npm test   # tsc ビルド + node --test (14件、実フィクスチャ + 合成水系使用)
```
