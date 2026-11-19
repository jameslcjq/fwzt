// 2026-11-18:
// - Stable positive integer actor numbers for the embedded legacy invoice module (/api/fpgl/web/*), replacing volatile
//   SQLite rowid lookups on auth_accounts (which has a TEXT primary key and can shift on VACUUM) while preserving
//   legacy travel user IDs from migration_account_id_map.
// - Complete the 56 ethnic groups in the 民族 value map so short forms (such as 回, 满, 壮, 苗, 维吾尔, 藏, 蒙古) map to
//   their standard names out of the box.
const otherEthnicGroups = [
  ['蒙古族', '蒙古'], ['回族', '回'], ['藏族', '藏'], ['维吾尔族', '维吾尔'], ['苗族', '苗'],
  ['彝族', '彝'], ['壮族', '壮'], ['布依族', '布依'], ['朝鲜族', '朝鲜'], ['满族', '满'],
  ['侗族', '侗'], ['瑶族', '瑶'], ['白族', '白'], ['土家族', '土家'], ['哈尼族', '哈尼'],
  ['哈萨克族', '哈萨克'], ['傣族', '傣'], ['黎族', '黎'], ['傈僳族', '傈僳'], ['佤族', '佤'],
  ['畲族', '畲'], ['高山族', '高山'], ['拉祜族', '拉祜'], ['水族', '水'], ['东乡族', '东乡'],
  ['纳西族', '纳西'], ['景颇族', '景颇'], ['柯尔克孜族', '柯尔克孜'], ['土族', '土'], ['达斡尔族', '达斡尔'],
  ['仫佬族', '仫佬'], ['羌族', '羌'], ['布朗族', '布朗'], ['撒拉族', '撒拉'], ['毛南族', '毛南'],
  ['仡佬族', '仡佬'], ['锡伯族', '锡伯'], ['阿昌族', '阿昌'], ['普米族', '普米'], ['塔吉克族', '塔吉克'],
  ['怒族', '怒'], ['乌孜别克族', '乌孜别克'], ['俄罗斯族', '俄罗斯'], ['鄂温克族', '鄂温克'], ['德昂族', '德昂'],
  ['保安族', '保安'], ['裕固族', '裕固'], ['京族', '京'], ['塔塔尔族', '塔塔尔'], ['独龙族', '独龙'],
  ['鄂伦春族', '鄂伦春'], ['赫哲族', '赫哲'], ['门巴族', '门巴'], ['珞巴族', '珞巴'], ['基诺族', '基诺'],
] as const

const ethnicityRowsSql = otherEthnicGroups
  .map(([standard, written], idx) => `  ('map-ethnicity-${idx + 2}', 'map-ethnicity', ${idx + 2}, '{"标准值":"${standard}","写法":"${written}"}')`)
  .join(',\n')

export const fixesAndGuardsMigration = {
  version: 29,
  name: 'fixes-and-guards',
  sql: `
CREATE TABLE auth_invoice_actors (
  account_uid TEXT PRIMARY KEY REFERENCES auth_accounts (account_uid),
  actor_no INTEGER NOT NULL UNIQUE CHECK (actor_no > 0)
) STRICT;

INSERT OR IGNORE INTO auth_invoice_actors (account_uid, actor_no)
  SELECT target_uid, CAST(source_id AS INTEGER)
  FROM migration_account_id_map
  WHERE source_system = 'travel' AND source_table = 'users'
    AND length(source_id) > 0 AND source_id NOT GLOB '*[^0-9]*'
    AND CAST(source_id AS INTEGER) > 0
  ORDER BY CAST(source_id AS INTEGER), target_uid;

INSERT OR IGNORE INTO core_lookup_rows (row_uid, table_uid, sort_order, values_json) VALUES
${ethnicityRowsSql};
`,
}
