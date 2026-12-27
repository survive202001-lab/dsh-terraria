using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using Microsoft.Xna.Framework;
using Terraria;
using Terraria.ID;
using Terraria.ModLoader;
using Terraria.ModLoader.IO;

namespace AgentBridge145;

/// <summary>击杀/伤害钩子：只给 toolbench 供数，不参与任何控制。</summary>
public class BridgeGlobalNPC : GlobalNPC
{
	public override void OnKill(NPC npc) => Bridge.RecordKill(npc);
}

public partial class Bridge
{
	// ---------- 世界持久化：日出计数、击杀、死亡 ----------
	int _dayNum = 1;
	bool _wasDay, _wasDead;
	int _deathsTotal, _deathsToday, _sessionKills;
	readonly Dictionary<int, int> _killsTotal = new();
	readonly Dictionary<int, int> _killsToday = new();
	int _lastKillType = -1;

	// ---------- DPS 滚动窗口（3 秒 = 180 tick） ----------
	const int DpsWindowTicks = 180;
	readonly int[] _dpsVal = new int[DpsWindowTicks];
	readonly int[] _dpsTick = new int[DpsWindowTicks];

	// ---------- 宝箱快照（角色 10 格内） ----------
	class ChestSnap
	{
		public int x, y, seenTick, dayNum;
		public readonly List<KeyValuePair<string, int>> items = new();
	}
	readonly Dictionary<long, ChestSnap> _chestSnaps = new();

	// ---------- 地图细格（16 tile）已探明 tile 计数 ----------
	int _mapTx, _mapTy, _fineCols, _fineRows, _sweepIdx;
	ushort[] _fineCount;

	// ------------------------------------------------------------
	// 持久化：写进世界存档（只有这几个统计数）
	// ------------------------------------------------------------
	static int[] FlattenDict(Dictionary<int, int> d)
	{
		var a = new int[d.Count * 2];
		int i = 0;
		foreach (var kv in d) { a[i++] = kv.Key; a[i++] = kv.Value; }
		return a;
	}

	static void FillDict(Dictionary<int, int> d, int[] a)
	{
		d.Clear();
		if (a == null) return;
		for (int i = 0; i + 1 < a.Length; i += 2) d[a[i]] = a[i + 1];
	}

	public override void SaveWorldData(TagCompound tag)
	{
		try {
			tag["abDayNum"] = _dayNum;
			tag["abDeathsTotal"] = _deathsTotal;
			tag["abDeathsToday"] = _deathsToday;
			tag["abKillsTotal"] = FlattenDict(_killsTotal);
			tag["abKillsToday"] = FlattenDict(_killsToday);
		}
		catch { }
	}

	public override void LoadWorldData(TagCompound tag)
	{
		try {
			_dayNum = tag.ContainsKey("abDayNum") ? Convert.ToInt32(tag["abDayNum"]) : 1;
			_deathsTotal = tag.ContainsKey("abDeathsTotal") ? Convert.ToInt32(tag["abDeathsTotal"]) : 0;
			_deathsToday = tag.ContainsKey("abDeathsToday") ? Convert.ToInt32(tag["abDeathsToday"]) : 0;
			FillDict(_killsTotal, tag.ContainsKey("abKillsTotal") ? tag["abKillsTotal"] as int[] : null);
			FillDict(_killsToday, tag.ContainsKey("abKillsToday") ? tag["abKillsToday"] as int[] : null);
		}
		catch { }
		ResetToolbenchRuntime();
	}

	/// <summary>每次进世界重置运行时数据（不动已持久化的统计）。</summary>
	void ResetToolbenchRuntime()
	{
		_wasDay = Main.dayTime;
		_wasDead = false;
		_sessionKills = 0;
		_lastKillType = -1;
		_chestSnaps.Clear();
		Array.Clear(_dpsVal, 0, _dpsVal.Length);
		Array.Clear(_dpsTick, 0, _dpsTick.Length);
		ResetMapCache();
	}

	void ResetMapCache()
	{
		_fineCount = null;
		_mapTx = _mapTy = _fineCols = _fineRows = _sweepIdx = 0;
	}

	public static void RecordKill(NPC npc)
	{
		var b = Instance;
		if (b == null || Main.gameMenu || npc == null) return;
		if (npc.friendly || npc.townNPC || npc.lifeMax <= 0) return;
		if (npc.SpawnedFromStatue) return;
		if (npc.type == NPCID.TargetDummy) return;
		int t = npc.netID;
		b._killsTotal.TryGetValue(t, out int total);
		b._killsTotal[t] = total + 1;
		b._killsToday.TryGetValue(t, out int today);
		b._killsToday[t] = today + 1;
		b._sessionKills++;
		b._lastKillType = t;
	}

	public static void RecordDamage(Player player, int damage)
	{
		var b = Instance;
		if (b == null || player == null || damage <= 0) return;
		if (player.whoAmI != Main.myPlayer) return;
		int slot = b._t % DpsWindowTicks;
		if (b._dpsTick[slot] == b._t) b._dpsVal[slot] += damage;
		else { b._dpsTick[slot] = b._t; b._dpsVal[slot] = damage; }
	}

	// ------------------------------------------------------------
	// 每 tick 维护
	// ------------------------------------------------------------
	void ToolbenchTick(Player p)
	{
		// 昼夜切换：黎明 dayNum +1，今日计数清零
		bool day = Main.dayTime;
		if (!_wasDay && day) {
			_dayNum++;
			_killsToday.Clear();
			_deathsToday = 0;
		}
		_wasDay = day;
		if (p.dead && !_wasDead) { _deathsTotal++; _deathsToday++; }
		_wasDead = p.dead;
		if (_t % 30 == 0) ScanNearbyChests(p);
		SweepMap();
	}

	void ScanNearbyChests(Player p)
	{
		try {
			if (Main.chest == null) return;
			int ptx = (int)(p.Center.X / 16f), pty = (int)(p.Center.Y / 16f);
			for (int i = 0; i < Main.chest.Length; i++) {
				var ch = Main.chest[i];
				if (ch == null) continue;
				float dx = ch.x + 1 - ptx, dy = ch.y + 1 - pty;
				if (dx * dx + dy * dy > 100f) continue; // 10 格内
				long key = ((long)ch.x << 32) | (uint)ch.y;
				if (!_chestSnaps.TryGetValue(key, out var snap)) {
					snap = new ChestSnap { x = ch.x, y = ch.y };
					_chestSnaps[key] = snap;
				}
				snap.seenTick = _t;
				snap.dayNum = _dayNum;
				snap.items.Clear();
				for (int k = 0; k < ch.item.Length; k++) {
					var it = ch.item[k];
					if (it == null || it.IsAir || it.stack <= 0) continue;
					snap.items.Add(new KeyValuePair<string, int>(ItemName(it.type), it.stack));
				}
			}
		}
		catch { }
	}

	void EnsureMap()
	{
		int tx = Main.maxTilesX, ty = Main.maxTilesY;
		if (_fineCount != null && _mapTx == tx && _mapTy == ty) return;
		_mapTx = tx; _mapTy = ty;
		_fineCols = (tx + 15) / 16;
		_fineRows = (ty + 15) / 16;
		_fineCount = new ushort[_fineCols * _fineRows];
		_sweepIdx = 0;
	}

	/// <summary>粗扫：每 tick 8 个 16×16 细格（跑完全图约 1~2 分钟，之后循环刷新）。</summary>
	void SweepMap()
	{
		if (Main.Map == null || Main.maxTilesX <= 0 || Main.maxTilesY <= 0) return;
		EnsureMap();
		int total = _fineCount.Length;
		if (total <= 0) return;
		for (int k = 0; k < 8; k++) {
			if (_sweepIdx >= total) _sweepIdx = 0;
			int idx = _sweepIdx++;
			int fx = idx % _fineCols, fy = idx / _fineCols;
			int x0 = fx * 16, y0 = fy * 16;
			int x1 = Math.Min(x0 + 16, _mapTx), y1 = Math.Min(y0 + 16, _mapTy);
			int cnt = 0;
			for (int yy = y0; yy < y1; yy++) {
				for (int xx = x0; xx < x1; xx++) {
					try { if (Main.Map[xx, yy].Light > 0.01f) cnt++; }
					catch { }
				}
			}
			_fineCount[idx] = (ushort)cnt;
		}
	}

	// ------------------------------------------------------------
	// 小工具
	// ------------------------------------------------------------
	string NpcName(int type)
	{
		try { return NPCID.Search.GetName(type); }
		catch { return type.ToString(); }
	}

	string EnvJson()
	{
		string tv = "", tml = "", mod = "";
		try { tv = Main.versionNumber ?? ""; } catch { }
		try { tml = ModLoader.versionedName ?? ""; } catch { }
		try { mod = Mod.Version.ToString(); } catch { }
		return "{\"terraria\":" + J(tv) + ",\"tml\":" + J(tml) + ",\"mod\":" + J(mod) + ",\"protocol\":\"1\"}";
	}

	string WorldId()
	{
		try {
			var d = Main.ActiveWorldFileData;
			if (d != null) return d.UniqueId.ToString();
		}
		catch { }
		return "";
	}

	string DifficultyName()
	{
		try {
			switch (Main.GameMode) {
				case 0: return "classic";
				case 1: return "expert";
				case 2: return "master";
				case 3: return "journey";
				default: return "unknown";
			}
		}
		catch { return "unknown"; }
	}

	string WeatherName(Player p)
	{
		try {
			if (Main.raining) return "rain";
			if (p.ZoneSandstorm) return "sandstorm";
		}
		catch { }
		return "clear";
	}

	string EventName()
	{
		try {
			if (Main.eclipse) return "eclipse";
			if (Main.bloodMoon) return "bloodMoon";
			if (Main.pumpkinMoon) return "pumpkinMoon";
			if (Main.snowMoon) return "snowMoon";
			if (Main.slimeRain) return "slimeRain";
			if (Main.invasionType > 0) {
				switch (Main.invasionType) {
					case 1: return "goblinArmy";
					case 2: return "frostLegion";
					case 3: return "pirates";
					case 4: return "martians";
					default: return "invasion";
				}
			}
		}
		catch { }
		return "";
	}

	string LayerName(float ty)
	{
		try {
			if (ty > Main.UnderworldLayer) return "underworld";
			if (ty > Main.rockLayer) return "cavern";
			if (ty > Main.worldSurface) return "underground";
			if (ty < Main.worldSurface * 0.3) return "space";
			return "surface";
		}
		catch { return "unknown"; }
	}

	string BiomeName(Player p)
	{
		try {
			if (p.ZoneDungeon) return "dungeon";
			if (p.ZoneUnderworldHeight) return "underworld";
			if (p.ZoneGlowshroom) return "glowshroom";
			if (p.ZoneCrimson) return "crimson";
			if (p.ZoneCorrupt) return "corrupt";
			if (p.ZoneHallow) return "hallow";
			if (p.ZoneJungle) return "jungle";
			if (p.ZoneSnow) return "snow";
			if (p.ZoneSandstorm) return "desert";
			if (p.ZoneDesert) return "desert";
			if (p.ZoneBeach) return "beach";
			if (p.ZoneMeteor) return "meteor";
			if (p.ZoneGraveyard) return "graveyard";
			return "forest";
		}
		catch { return "unknown"; }
	}

	static float Mph(Player p)
	{
		try { return p.velocity.Length() * 60f / 16f * 2f * 3600f / 5280f; }
		catch { return 0f; }
	}

	int DpsNow()
	{
		int floor = _t - DpsWindowTicks + 1;
		int sum = 0;
		for (int i = 0; i < DpsWindowTicks; i++) {
			if (_dpsTick[i] >= floor && _dpsTick[i] <= _t && _dpsVal[i] > 0) sum += _dpsVal[i];
		}
		return (int)Math.Round(sum * 60.0 / DpsWindowTicks);
	}

	int CountEnemies(Player p, float rangePx)
	{
		int n = 0;
		try {
			for (int i = 0; i < Main.npc.Length; i++) {
				var npc = Main.npc[i];
				if (npc == null || !npc.active || npc.life <= 0) continue;
				if (npc.friendly || npc.townNPC) continue;
				if (npc.type == NPCID.TargetDummy) continue;
				if (Vector2.Distance(npc.Center, p.Center) <= rangePx) n++;
			}
		}
		catch { }
		return n;
	}

	string RarestNearby(Player p, float rangePx)
	{
		string best = null;
		int bestRarity = 0;
		try {
			for (int i = 0; i < Main.npc.Length; i++) {
				var npc = Main.npc[i];
				if (npc == null || !npc.active || npc.life <= 0) continue;
				if (npc.townNPC) continue;
				if (Vector2.Distance(npc.Center, p.Center) > rangePx) continue;
				int r = 0;
				try { r = npc.rarity; } catch { }
				if (r > bestRarity) { bestRarity = r; best = NpcName(npc.netID); }
			}
		}
		catch { }
		return best;
	}

	void DetectOre(Player p, int radius, out string name, out int count)
	{
		name = null; count = 0;
		try {
			int cx = (int)(p.Center.X / 16f), cy = (int)(p.Center.Y / 16f);
			int bestD = int.MaxValue, bestType = -1;
			var counts = new Dictionary<int, int>();
			int maxTile = TileID.Sets.Ore.Length;
			for (int dx = -radius; dx <= radius; dx++) {
				for (int dy = -radius; dy <= radius; dy++) {
					int x = cx + dx, y = cy + dy;
					if (!WorldGen.InWorld(x, y, 1)) continue;
					Tile t = Main.tile[x, y];
					if (!t.HasTile) continue;
					int ty = t.TileType;
					if (ty <= 0 || ty >= maxTile) continue;
					if (!TileID.Sets.Ore[ty]) continue;
					counts.TryGetValue(ty, out int c);
					counts[ty] = c + 1;
					int d = dx * dx + dy * dy;
					if (d < bestD) { bestD = d; bestType = ty; }
				}
			}
			if (bestType >= 0) {
				name = TileName(bestType);
				counts.TryGetValue(bestType, out count);
			}
		}
		catch { }
	}

	// ---------- 工具归类 ----------
	static void ToolKinds(Item it, List<string> k)
	{
		if (it == null || it.IsAir) return;
		if (it.pick > 0 && !k.Contains("pick")) k.Add("pick");
		if (it.axe > 0 && !k.Contains("axe")) k.Add("axe");
		if (it.hammer > 0 && !k.Contains("hammer")) k.Add("hammer");
		if (it.fishingPole > 0 && !k.Contains("fishing")) k.Add("fishing");
		string id = ItemName(it.type);
		if (!string.IsNullOrEmpty(id)) {
			if (id.Contains("BugNet") && !k.Contains("net")) k.Add("net");
			if ((id.Contains("WireCutter") || id == "GrandDesign") && !k.Contains("wire")) k.Add("wire");
		}
	}

	static bool IsToolItem(Item it)
	{
		if (it == null || it.IsAir || it.stack <= 0) return false;
		var k = new List<string>();
		ToolKinds(it, k);
		return k.Count > 0;
	}

	string ItemKind(Item it)
	{
		var k = new List<string>();
		ToolKinds(it, k);
		if (k.Count > 0) return "tool";
		if (it.accessory) return "accessory";
		if (it.potion || it.healLife > 0 || it.healMana > 0) return "potion";
		if (it.createTile >= 0 || it.createWall >= 0) return "block";
		if (it.damage > 0) return "weapon";
		return "item";
	}

	string KindsJson(List<string> k)
	{
		var sb = new StringBuilder("[");
		for (int i = 0; i < k.Count; i++) { if (i > 0) sb.Append(','); sb.Append(J(k[i])); }
		sb.Append(']');
		return sb.ToString();
	}

	static string ItemKindsJson(Item it)
	{
		var k = new List<string>();
		if (it != null && !it.IsAir) ToolKinds(it, k);
		var sb = new StringBuilder("[");
		for (int i = 0; i < k.Count; i++) { if (i > 0) sb.Append(','); sb.Append(J(k[i])); }
		sb.Append(']');
		return sb.ToString();
	}

	string ToolJson(Item it, int slot, bool held)
	{
		if (it == null || it.IsAir) return "null";
		var k = new List<string>();
		ToolKinds(it, k);
		var sb = new StringBuilder(160);
		sb.Append("{\"slot\":").Append(slot + 1)
		  .Append(",\"item\":").Append(J(ItemName(it.type)))
		  .Append(",\"kinds\":").Append(KindsJson(k))
		  .Append(",\"held\":").Append(held ? "true" : "false")
		  .Append(",\"pick\":").Append(it.pick)
		  .Append(",\"axe\":").Append(it.axe)
		  .Append(",\"hammer\":").Append(it.hammer)
		  .Append(",\"damage\":").Append(it.damage)
		  .Append(",\"useTime\":").Append(it.useTime)
		  .Append(",\"fishingPole\":").Append(it.fishingPole)
		  .Append('}');
		return sb.ToString();
	}

	string LastKillJson()
	{
		if (_lastKillType < 0) return "null";
		_killsTotal.TryGetValue(_lastKillType, out int total);
		_killsToday.TryGetValue(_lastKillType, out int today);
		return "{\"npc\":" + J(NpcName(_lastKillType)) + ",\"total\":" + total + ",\"today\":" + today + ",\"count\":" + total + "}";
	}

	// ------------------------------------------------------------
	// toolbench.json 写出（约每 1.5 秒一次）
	// ------------------------------------------------------------
	void WriteToolbench()
	{
		var p = Main.LocalPlayer;
		if (p == null || !p.active) return;
		try {
			var sb = new StringBuilder(12288);
			sb.Append("{\"schema\":1,\"tick\":").Append(_t);
			sb.Append(",\"session\":").Append(J(_session));
			sb.Append(",\"worldId\":").Append(J(WorldId()));
			sb.Append(",\"real\":").Append(J(DateTime.UtcNow.ToString("o")));
			sb.Append(",\"env\":").Append(EnvJson());

			float ptx = p.Center.X / 16f, pty = p.Center.Y / 16f;
			int depthFeet = (int)Math.Round((pty - Main.worldSurface) * 2.0);
			int compassFeet = (int)Math.Round((ptx - Main.maxTilesX / 2f) * 2.0);
			string ev = EventName();
			sb.Append(",\"time\":{\"dayNum\":").Append(_dayNum)
			  .Append(",\"isDay\":").Append(Main.dayTime ? "true" : "false")
			  .Append(",\"time\":").Append(Main.time.ToString("0.0", Inv))
			  .Append(",\"dayLength\":").Append(Main.dayLength)
			  .Append(",\"nightLength\":").Append(Main.nightLength)
			  .Append(",\"moonPhase\":").Append(Main.moonPhase)
			  .Append(",\"weather\":").Append(J(WeatherName(p)))
			  .Append(",\"windSpeedMph\":").Append(Main.windSpeedCurrent.ToString("0.0", Inv))
			  .Append(",\"windDir\":").Append(J(Main.windSpeedCurrent > 0.05f ? "east" : (Main.windSpeedCurrent < -0.05f ? "west" : "calm")))
			  .Append(",\"event\":").Append(string.IsNullOrEmpty(ev) ? "null" : J(ev))
			  .Append('}');

			sb.Append(",\"location\":{\"x\":").Append(F(ptx)).Append(",\"y\":").Append(F(pty))
			  .Append(",\"depthFeet\":").Append(depthFeet)
			  .Append(",\"layer\":").Append(J(LayerName(pty)))
			  .Append(",\"compassFeet\":").Append(compassFeet)
			  .Append(",\"biome\":").Append(J(BiomeName(p)))
			  .Append(",\"inWater\":").Append(p.wet ? "true" : "false")
			  .Append(",\"inLava\":").Append(p.lavaWet ? "true" : "false")
			  .Append(",\"spawnTileX\":").Append(Main.spawnTileX)
			  .Append(",\"spawnTileY\":").Append(Main.spawnTileY)
			  .Append('}');

			DetectOre(p, 30, out string oreName, out int oreCount);
			sb.Append(",\"info\":{")
			  .Append("\"radar\":{\"enemiesNearby\":").Append(CountEnemies(p, 40f * 16f)).Append('}')
			  .Append(",\"lifeform\":{\"name\":").Append(RarestNearby(p, 80f * 16f) == null ? "null" : J(RarestNearby(p, 80f * 16f))).Append('}')
			  .Append(",\"metalDetector\":{\"detected\":").Append(oreName == null ? "null" : "{\"ore\":" + J(oreName) + ",\"count\":" + oreCount + "}").Append('}')
			  .Append(",\"stopwatch\":{\"mph\":").Append(Mph(p).ToString("0.0", Inv)).Append('}')
			  .Append(",\"fishing\":{\"power\":").Append(p.fishingSkill).Append('}')
			  .Append(",\"dps\":{\"value\":").Append(DpsNow()).Append(",\"windowSec\":3.0}")
			  .Append(",\"tally\":{\"lastKill\":").Append(LastKillJson()).Append('}')
			  .Append(",\"notes\":[\"radar=40格内存活敌怪数；lifeform=80格内 rarity 最高的NPC；metalDetector=30格内最近矿石；stopwatch=速度换算mph；fishing=Player.fishingSkill；dps=模组3秒滚动窗口Own伤害。以上为模组推算值。\"]")
			  .Append('}');

			// inventory
			sb.Append(",\"inventory\":[");
			int n = 0;
			for (int i = 0; i < 50; i++) {
				var it = p.inventory[i];
				if (it == null || it.IsAir || it.stack <= 0) continue;
				if (n++ > 0) sb.Append(',');
				sb.Append("{\"slot\":").Append(i + 1)
				  .Append(",\"item\":").Append(J(ItemName(it.type)))
				  .Append(",\"stack\":").Append(it.stack)
				  .Append(",\"kind\":").Append(J(ItemKind(it))).Append('}');
			}
			sb.Append(']');

			// tools
			sb.Append(",\"tools\":{\"current\":").Append(ToolJson(p.HeldItem, p.selectedItem, true));
			sb.Append(",\"carried\":[");
			n = 0;
			for (int i = 0; i < 50; i++) {
				var it = p.inventory[i];
				if (!IsToolItem(it)) continue;
				if (n++ > 0) sb.Append(',');
				sb.Append(ToolJson(it, i, i == p.selectedItem));
			}
			sb.Append("]}");

			// storage：宝箱快照 + 四类随身仓库
			sb.Append(",\"storage\":{\"chests\":[");
			n = 0;
			foreach (var c in _chestSnaps.Values) {
				if (n++ > 0) sb.Append(',');
				sb.Append("{\"x\":").Append(c.x).Append(",\"y\":").Append(c.y)
				  .Append(",\"seenTick\":").Append(c.seenTick).Append(",\"dayNum\":").Append(c.dayNum)
				  .Append(",\"items\":[");
				int m = 0;
				foreach (var kv in c.items) {
					if (m++ > 0) sb.Append(',');
					sb.Append('[').Append(J(kv.Key)).Append(',').Append(kv.Value).Append(']');
				}
				sb.Append("]}");
			}
			sb.Append("],\"banks\":{");
			BankJson(sb, "piggy", p.bank);
			sb.Append(',');
			BankJson(sb, "safe", p.bank2);
			sb.Append(',');
			BankJson(sb, "forge", p.bank3);
			sb.Append(',');
			BankJson(sb, "voidVault", p.bank4);
			sb.Append("}}");

			// kills
			int total = 0, today = 0;
			foreach (var kv in _killsTotal) total += kv.Value;
			foreach (var kv in _killsToday) today += kv.Value;
			sb.Append(",\"kills\":{\"total\":").Append(total).Append(",\"today\":").Append(today)
			  .Append(",\"session\":").Append(_sessionKills)
			  .Append(",\"deathsTotal\":").Append(_deathsTotal)
			  .Append(",\"deathsToday\":").Append(_deathsToday)
			  .Append(",\"byNpc\":{");
			n = 0;
			foreach (var kv in _killsTotal) {
				if (n++ > 0) sb.Append(',');
				_killsToday.TryGetValue(kv.Key, out int td);
				sb.Append(J(NpcName(kv.Key))).Append(":{\"total\":").Append(kv.Value).Append(",\"today\":").Append(td).Append('}');
			}
			sb.Append("}}");

			// map
			BuildMapJson(sb, p);

			sb.Append('}');
			Wr("toolbench.json", sb.ToString());
		}
		catch (Exception e) {
			Log("toolbench ERR " + e.GetType().Name + ": " + e.Message);
		}
	}

	void BankJson(StringBuilder sb, string key, Chest chest)
	{
		var items = chest != null ? chest.item : null;
		sb.Append(J(key)).Append(":[");
		int n = 0;
		if (items != null) {
			for (int i = 0; i < items.Length; i++) {
				var it = items[i];
				if (it == null || it.IsAir || it.stack <= 0) continue;
				if (n++ > 0) sb.Append(',');
				sb.Append('[').Append(J(ItemName(it.type))).Append(',').Append(it.stack).Append(']');
			}
		}
		sb.Append(']');
	}

	void BuildMapJson(StringBuilder sb, Player p)
	{
		EnsureMap();
		int cw = (_mapTx + 127) / 128, ch = (_mapTy + 127) / 128;
		var vals = new char[cw * ch];
		long totalExplored = 0;
		int minCx = cw, minCy = ch, maxCx = -1, maxCy = -1;
		for (int cy = 0; cy < ch; cy++) {
			for (int cx = 0; cx < cw; cx++) {
				int x0 = cx * 128, y0 = cy * 128;
				int x1 = Math.Min(x0 + 128, _mapTx), y1 = Math.Min(y0 + 128, _mapTy);
				int sum = 0;
				int fx0 = cx * 8, fy0 = cy * 8;
				int fx1 = Math.Min(fx0 + 8, _fineCols), fy1 = Math.Min(fy0 + 8, _fineRows);
				for (int fy = fy0; fy < fy1; fy++) {
					for (int fx = fx0; fx < fx1; fx++) sum += _fineCount[fy * _fineCols + fx];
				}
				totalExplored += sum;
				int area = (x1 - x0) * (y1 - y0);
				int digit = 0;
				if (sum > 0) {
					digit = (int)Math.Round(sum * 10.0 / Math.Max(1, area));
					if (digit < 1) digit = 1;
					if (digit > 9) digit = 9;
				}
				vals[cy * cw + cx] = (char)('0' + digit);
				if (sum > 0) {
					if (cx < minCx) minCx = cx;
					if (cx > maxCx) maxCx = cx;
					if (cy < minCy) minCy = cy;
					if (cy > maxCy) maxCy = cy;
				}
			}
		}
		double pct = 100.0 * totalExplored / Math.Max(1.0, (double)_mapTx * _mapTy);
		sb.Append(",\"map\":{\"coarse\":128,\"cols\":").Append(cw).Append(",\"rows\":").Append(ch)
		  .Append(",\"values\":").Append(J(new string(vals)))
		  .Append(",\"exploredPct\":").Append(pct.ToString("0.00", Inv))
		  .Append(",\"bbox\":");
		if (maxCx < 0) sb.Append("null");
		else {
			sb.Append("{\"x0\":").Append(minCx * 128)
			  .Append(",\"y0\":").Append(minCy * 128)
			  .Append(",\"x1\":").Append(Math.Min((maxCx + 1) * 128, _mapTx))
			  .Append(",\"y1\":").Append(Math.Min((maxCy + 1) * 128, _mapTy)).Append('}');
		}
		int ptx = (int)(p.Center.X / 16f), pty = (int)(p.Center.Y / 16f);
		int fcx = ptx / 16, fcy = pty / 16;
		const int half = 16;
		int fx0w = Math.Max(0, fcx - half), fx1w = Math.Min(_fineCols - 1, fcx + half);
		int fy0w = Math.Max(0, fcy - half), fy1w = Math.Min(_fineRows - 1, fcy + half);
		sb.Append(",\"fine\":{\"ox\":").Append(fx0w * 16).Append(",\"oy\":").Append(fy0w * 16)
		  .Append(",\"w\":").Append(Math.Max(0, fx1w - fx0w + 1))
		  .Append(",\"h\":").Append(Math.Max(0, fy1w - fy0w + 1))
		  .Append(",\"cell\":16,\"rows\":[");
		for (int fy = fy0w; fy <= fy1w; fy++) {
			if (fy > fy0w) sb.Append(',');
			sb.Append('"');
			for (int fx = fx0w; fx <= fx1w; fx++) sb.Append(_fineCount[fy * _fineCols + fx] > 0 ? '1' : '0');
			sb.Append('"');
		}
		sb.Append("]}}");
	}
}
