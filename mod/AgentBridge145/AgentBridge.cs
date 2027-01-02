using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Security.Cryptography;
using Microsoft.Xna.Framework.Input;
using Microsoft.Xna.Framework;
using Microsoft.Xna.Framework.Graphics;
using Terraria;
using Terraria.ID;
using Terraria.ModLoader;
using Terraria.ModLoader.Config;

namespace AgentBridge145;

public class AgentBridgeMod : Mod
{
	public static ModKeybind KeyPause, KeyMode, KeyCycle;

	// 显示当前分配到的键名（用户在「设置 → 键位 → AgentBridge145」改过就跟着变）
	public static string KeyLabel(ModKeybind kb, string fallback)
	{
		try {
			var keys = kb != null ? kb.GetAssignedKeys() : null;
			if (keys != null && keys.Count > 0 && !string.IsNullOrEmpty(keys[0])) return keys[0];
		} catch { }
		return fallback;
	}

	public override void Load()
	{
		// 默认不绑定：F9 等常用键会和玩家自己的快捷键冲突；玩家可在「设置 → 键位 → AgentBridge145」里自行绑定。
		KeyPause = KeybindLoader.RegisterKeybind(this, "PauseAI", Keys.None);
		KeyMode = KeybindLoader.RegisterKeybind(this, "ToggleDevMode", Keys.F8);
		KeyCycle = KeybindLoader.RegisterKeybind(this, "CycleMode", Keys.V);
		try {
			if (!Directory.Exists(Bridge.Dir)) Directory.CreateDirectory(Bridge.Dir);
			Main.NewText("[bridge] AgentBridge loaded");
		}
		catch { }
	}
}

public class BridgePlayer : ModPlayer
{
	public override void SetControls()
	{
		var b = Bridge.Instance;
		if (b != null) b.ApplyControls(Player);
	}

	public override void OnHitNPCWithItem(Item item, NPC target, NPC.HitInfo hit, int damageDone)
		=> Bridge.RecordDamage(Player, damageDone);

	public override void OnHitNPCWithProj(Projectile proj, NPC target, NPC.HitInfo hit, int damageDone)
		=> Bridge.RecordDamage(Player, damageDone);
}

public class BridgeConfig : ModConfig
{
	public override ConfigScope Mode => ConfigScope.ClientSide;
	public bool DevMode;
	public bool PauseAI;
	public override void OnChanged() => Bridge.OnConfigChanged(DevMode, PauseAI);
}

public class BridgeCmd : ModCommand
{
	public override CommandType Type => CommandType.Chat;
	public override string Command => "bridge";
	public override string Usage => "/bridge dev|play|pause|resume|status";
	public override string Description => "AgentBridge mode and pause control";
	public override void Action(CommandCaller caller, string input, string[] args) => Bridge.HandleCommand(args);
}

public partial class Bridge : ModSystem
{
	class Cmd
	{
		public string op = "";
		public int x, y, ms, count, range, n, dx, dy;
		public string item = "";
		public string session = "";
		public string mode = "";
		public string source = "";
		public int seq;
		public string taskId = "";
	}

	public static string Dir => Path.Combine(Main.SavePath, "AgentBridge");
	static string P(string n) => Path.Combine(Dir, n);
	static readonly UTF8Encoding U8 = new UTF8Encoding(false);
	static int _wrWarnAt;
	static string _wrWarn = "";
	static void WarnWrite(string name, string err)
	{
		// Self-check alarm: a wrong/dead bridge dir used to fail silently and swallow writes.
		// Surface it in game chat (throttled), so a mislinked AgentBridge folder is visible immediately.
		int now = Environment.TickCount;
		string key = name + "|" + err;
		if (key == _wrWarn && unchecked(now - _wrWarnAt) < 30000) return;
		_wrWarn = key; _wrWarnAt = now;
		try { if (!Main.gameMenu) Main.NewText("[AgentBridge] 写入 " + name + " 失败: " + err + " — 请检查桥接目录 " + Dir, (byte)255, (byte)120, (byte)120); } catch { }
	}
	static void Wr(string name, string text) {
		try {
			Directory.CreateDirectory(Dir);
			string tmp = P(name + ".tmp");
			File.WriteAllText(tmp, text, U8);
			try { File.Move(tmp, P(name), true); }
			catch { File.Copy(tmp, P(name), true); File.Delete(tmp); }
		} catch (Exception ex) { WarnWrite(name, ex.Message); }
	}
	static void Ap(string name, string text) { try { Directory.CreateDirectory(Dir); File.AppendAllText(P(name), text, U8); } catch (Exception ex) { WarnWrite(name, ex.Message); } }
	// ---------- 诊断事件流（模块四：排错机制） ----------
	// 每条一行 JSON：t/real/level/code/msg/data，供 terraria_diagnose 读；超过 2MB 轮转成 diag.old.jsonl。
	// 只写关键点（启动/暂停/失败回执/异常/拒绝包/审计损坏），不做每 tick 日志，避免膨胀。
	void Diag(string level, string code, string msg, string dataJson = null)
	{
		try {
			string f = P("diag.jsonl");
			try { var fi = new FileInfo(f); if (fi.Exists && fi.Length > 2 * 1024 * 1024) File.Move(f, P("diag.old.jsonl"), true); } catch { }
			string line = "{\"t\":" + _t + ",\"real\":\"" + DateTime.Now.ToString("o") + "\",\"level\":\"" + level + "\",\"code\":\"" + code + "\",\"session\":\"" + _session + "\",\"mode\":\"" + ModeName + "\",\"msg\":" + J(msg ?? "")
				+ (string.IsNullOrEmpty(dataJson) ? "" : ",\"data\":" + dataJson) + "}\n";
			Ap("diag.jsonl", line);
		} catch { }
	}
	static readonly CultureInfo Inv = CultureInfo.InvariantCulture;

	readonly Queue<Cmd> _q = new();
	Cmd _cur;
	int _t, _cyc, _cd, _stuck, _lastSeq = -1, _mineTry;
	bool _god;
	bool _hover;
	System.Collections.Generic.List<Microsoft.Xna.Framework.Point> _path;
	int _pi, _stuckT, _jumpTries;
	int _hits;

	class Receipt
	{
		public int seq; public string op = ""; public string status = ""; public string reason = ""; public int tick;
		public string taskId = ""; public string evidence = "{}";
		public string risk = ""; public int elapsedTicks = -1; public long elapsedMs = -1;
	}

	class TaskState
	{
		public string id = "", title = "", state = "queued", reason = "", mode = "", lastOp = "", lastResult = "", lastReason = "";
		public int seq, total, completed, ok, failed, stopped, startedTick = -1, endedTick = -1;
		public long wallStartMs = 0, wallMs = -1;
	}

	class Snap
	{
		public int tick, hp, hpMax, mp, mpMax, inv, hostileCount;
		public float px, py;
		public long hostileHp;
		public string held = "";
	}

	string _session = "";
	bool _dev;
	bool _paused;
	string _pauseReason = "";
	int _failStreak;
	readonly List<Receipt> _receipts = new();
	readonly List<TaskState> _tasks = new();
	Snap _pre;
	string _proofKind = "";
	int _proofX, _proofY;
	bool _proofHad;
	int _opStartTick = -1;
	Stopwatch _opSw;
	string _leaseId = "";
	long _leaseTtlMs = 5000, _leaseUntilMs, _lastHeartbeatCounter = -1;
	string _lastHeartbeatRaw = "";
	bool _leaseRequired, _leaseActive;
	int _lastAck;
	string _auditPrev = "";
	long _auditLen = -1;
	int _modeConfirm;
	bool _learning;
	int _mode;
	bool _auditBroken;
	int _walkDir, _walkUntil, _climbUntil;
	int _learnCyc;
	System.Text.StringBuilder _learnBuf = new System.Text.StringBuilder();
	static readonly HashSet<string> DevOps = new() { "tp","god","smite","scoop","spawn","invasion","lootnear","chestitems","save","exit","hover","digdown","dig","probe","bridge","buffself","placewall","nav" };

	public static Bridge Instance;

	// ---------- 增量事件流（持续感知：事件只追加，控制器按游标取增量） ----------
	class Ev { public int seq, tick; public string type = "", data = ""; }
	const int EventsMax = 80;
	readonly List<Ev> _events = new();
	int _eventSeq;
	int _lastHp = -1;

	void Emit(string type, string data = "")
	{
		_events.Add(new Ev { seq = ++_eventSeq, tick = _t, type = type, data = data ?? "" });
		while (_events.Count > EventsMax) _events.RemoveAt(0);
	}

	public override void Load()
	{
		Instance = this;
		_session = DateTime.Now.ToString("yyyyMMdd-HHmmss") + "-" + Guid.NewGuid().ToString("N").Substring(0, 6);
		EnsureDir();
		LoadAuditTail();
		Audit("startup", "{}", "ok");
		WriteHello(false);
		Diag("info", "startup", "mod loaded; dir=" + Dir);
	}

	void WriteHello(bool inWorld)
	{
		try {
			Wr("hello.json",
				"{\"session\":\"" + _session + "\",\"mode\":\"" + ModeName +
				"\",\"inWorld\":" + (inWorld ? "true" : "false") +
				",\"paused\":" + (_paused ? "true" : "false") +
				",\"pauseReason\":\"" + _pauseReason + "\",\"tick\":" + _t +
				",\"dir\":" + J(Dir) +
				",\"real\":\"" + DateTime.Now.ToString("o") + "\"}");
		} catch { }
	}
	float _prevX;
	string _last = "";
	string _status = "idle";
	readonly List<string> _log = new();

	public override void PostUpdateEverything()
	{
		// controls are applied in BridgePlayer.PreUpdate (before player physics)
		if (Main.gameMenu) return;
		if (Main.netMode != NetmodeID.SinglePlayer) return;
		var p = Main.LocalPlayer;
		if (p == null || !p.active) return;
		if (AgentBridgeMod.KeyPause != null && AgentBridgeMod.KeyPause.JustPressed) TogglePause();
		if (AgentBridgeMod.KeyMode != null && AgentBridgeMod.KeyMode.JustPressed) ToggleModeRequest();
		_t++;
		try {
			if (_lastHp >= 0 && p.statLife < _lastHp && !p.dead)
				Emit("damaged", "{\"hp\":" + p.statLife + ",\"hpMax\":" + p.statLifeMax2 + ",\"delta\":" + (p.statLife - _lastHp) + "}");
			_lastHp = p.statLife;
		} catch { }
		try { ToolbenchTick(p); } catch { }
		if (_t % 10 == 0) WriteHello(true);
		if (p.dead && !_paused) Pause("dead");
		if (_dev && p.breath < p.breathMax) p.breath = p.breathMax;
		if (_god) { p.statLife = p.statLifeMax2; p.statMana = p.statManaMax2; }
		if (_hover) { p.velocity = Vector2.Zero; p.fallStart = (int)(p.position.Y / 16f); }
		try {
			// 心跳每个 tick 都读（便宜且能防止卡顿 > ttl 时 CheckLease 误暂停）；命令文件仍每 5 tick 读一次。
			PollHeartbeat();
			if (_t % 5 == 0) Poll();
			CheckLease();
			Step();
			if (_t % 10 == 0) WriteState();
			if (_t % 30 == 0) WriteToolbench();
		}
		catch (Exception e) {
			Log("ERR " + e.GetType().Name + ": " + e.Message);
			Diag("error", "update-exception", e.GetType().Name + ": " + e.Message);
			_status = "ERR " + e.GetType().Name + ": " + e.Message;
			_cur = null;
		}
	}

	public string ModeName => _mode == 2 ? "learning" : (_mode == 3 ? "dev" : (_mode == 1 ? "coding" : "play"));

	void FlushLearn()
	{
		try {
			if (_learnBuf.Length == 0) return;
			Directory.CreateDirectory(P(""));
			Ap("learn.jsonl", _learnBuf.ToString());
			_learnBuf.Clear();
		} catch { }
	}

	void CycleMode()
	{
		FlushLearn();
		int next = (_mode + 1) % 3;
		SetMode(next);
	}

	public void ApplyControls(Player p)
	{
		if (p == null || !p.active || !_ready) return;
		if (_learning && !Main.gameMenu) {
			try {
				int mwx = (int)((Main.mouseX + Main.screenPosition.X) / 16f);
				int mwy = (int)((Main.mouseY + Main.screenPosition.Y) / 16f);
				_learnBuf.Append("{\"session\":" + J(_session) + ",\"t\":" + _t + ",\"ts\":\"" + DateTime.Now.ToString("HH:mm:ss.fff") + "\""
					+ ",\"x\":" + (int)p.Center.X + ",\"y\":" + (int)p.Center.Y
					+ ",\"vx\":" + Math.Round(p.velocity.X,1) + ",\"vy\":" + Math.Round(p.velocity.Y,1)
					+ ",\"left\":" + (p.controlLeft?"1":"0") + ",\"right\":" + (p.controlRight?"1":"0")
					+ ",\"jump\":" + (p.controlJump?"1":"0") + ",\"down\":" + (p.controlDown?"1":"0")
					+ ",\"use\":" + (p.controlUseItem?"1":"0") + ",\"use_tile\":" + (p.controlUseTile?"1":"0")
					+ ",\"mouse_left\":" + (Main.mouseLeft?"1":"0") + ",\"mouse_right\":" + (Main.mouseRight?"1":"0")
					+ ",\"mouse_x\":" + mwx + ",\"mouse_y\":" + mwy
					+ ",\"held\":" + J(p.HeldItem != null ? p.HeldItem.Name : "") + "}\n");
				if (++_learnCyc >= 20) { _learnCyc = 0; FlushLearn(); }
			} catch { }
		}
		if (_t < _jumpUntil) p.controlJump = true;
		if (!Main.gameMenu && !Main.drawingPlayerChat && AgentBridgeMod.KeyCycle != null && AgentBridgeMod.KeyCycle.JustPressed) {
			if (_uiConfirm > 0 && _t <= _uiConfirm) { _uiConfirm = 0; CycleMode(); }
			else { _uiConfirm = _t + 180; Main.NewText("[bridge] 再按一次 " + AgentBridgeMod.KeyLabel(AgentBridgeMod.KeyCycle, "V") + " 切换模式（PLAY/CODING/LEARNING）", Color.Yellow); }
		}
		if (_t < _walkUntil && _walkDir != 0) { if (_walkDir < 0) p.controlLeft = true; else p.controlRight = true; }
		if (_t < _climbUntil) p.controlUp = true;
		// 游戏内虚拟鼠标光标：把 Main.mouseX/Y 指向指定方块的屏幕位置（与游戏自身鼠标常量一致）。
		if (_t < _cursorUntil) {
			Main.mouseX = (int)(_cursorX * 16 + 8 - Main.screenPosition.X);
			Main.mouseY = (int)(_cursorY * 16 + 8 - Main.screenPosition.Y);
		}
		// 虚拟点击：右键=使用方块（开关门/开箱等，controlUseTile），左键=使用手持物（controlUseItem）。
		if (_t < _clickUntil) {
			if (_clickRight) { p.controlUseTile = true; Main.mouseRight = true; }
			else { p.controlUseItem = true; Main.mouseLeft = true; }
		}
		if (_t < _holdUntil) {
			foreach (var k in _holdKeys) {
				var key = (k ?? "").Trim();
				if (key == "left") p.controlLeft = true;
				else if (key == "right") p.controlRight = true;
				else if (key == "jump" || key == "up") { p.controlJump = true; p.controlUp = true; }
				else if (key == "down") p.controlDown = true;
				else if (key == "use") p.controlUseItem = true;
				else if (key == "quickheal") p.controlQuickHeal = true;
			}
		}
	}

	static bool _suppressCfg;
	int _uiConfirm;
	int _jumpUntil;
	int _cursorUntil;
	int _cursorX, _cursorY;
	int _clickUntil;
	bool _clickRight;
	int _holdUntil;
	string[] _holdKeys = new string[0];
	bool _ready;

	public static void OnConfigChanged(bool dev, bool paused)
	{
		var b = Instance;
		if (b == null || !b._ready || _suppressCfg) return;
		if (dev != b._dev) b.SetMode(dev);
		if (paused && !b._paused) b.Pause("config");
		if (!paused && b._paused && b._pauseReason == "config") b.TogglePause();
	}

	public override void PostDrawInterface(SpriteBatch sb)
	{
		if (Main.gameMenu || !_ready) return;
		var font = Terraria.GameContent.FontAssets.MouseText.Value;
		string label = "[AB] " + ModeName.ToUpper() + (_paused ? " | PAUSED" : "");
		var size = font.MeasureString(label);
		var pos = new Vector2(Main.screenWidth - size.X - 14f, 96f);
		var rect = new Rectangle((int)pos.X - 6, (int)pos.Y - 4, (int)size.X + 12, (int)size.Y + 8);
		Color col = _dev ? new Color(255, 140, 120) : new Color(150, 235, 150);
		if (rect.Contains(Main.mouseX, Main.mouseY)) col = Color.Yellow;
		Utils.DrawBorderString(sb, label, pos, col);
		if (Main.mouseLeft && Main.mouseLeftRelease && rect.Contains(Main.mouseX, Main.mouseY)) {
			if (_uiConfirm > 0 && _t <= _uiConfirm) { _uiConfirm = 0; CycleMode(); }
			else { _uiConfirm = _t + 180; Main.NewText("[bridge] 3 秒内再点一次：PLAY -> CODING -> LEARNING", Color.Yellow); }
		}
	}

	public override void OnWorldLoad()
	{
		try {
			var cfg = ModContent.GetInstance<BridgeConfig>();
			if (cfg != null) { _suppressCfg = true; cfg.DevMode = false; cfg.PauseAI = false; _suppressCfg = false; }
		} catch { }
		StopAll("world-load");
		_mode = 0; _dev = false; _learning = false; _ready = true; ClearTransient();
		try { ResetToolbenchRuntime(); } catch { }
		_lastHp = -1;
		try { _events.Clear(); Emit("world", "{\"name\":" + J(Main.worldName) + "}"); } catch { }
		_failStreak = 0;
		_leaseActive = false; _leaseRequired = false; _leaseId = ""; _leaseUntilMs = 0;
		try { WriteHello(true); } catch { }
		// fail-closed: 安全暂停不被世界加载顺手清除；只有游戏内人工确认（/bridge resume / 配置取消暂停）才能解除。
		try {
			string f = P("seq.txt");
			if (File.Exists(f) && int.TryParse(File.ReadAllText(f), out int sq)) _lastSeq = sq;
		} catch { }
	}

	void Log(string s)
	{
		_log.Add("[" + _t + "] " + s);
		if (_log.Count > 25) _log.RemoveAt(0);
	}

	void PollHeartbeat()
	{
		string f = P("heartbeat.json");
		if (!File.Exists(f)) return;
		string txt;
		try { txt = File.ReadAllText(f, U8); } catch { return; }
		if (txt == _lastHeartbeatRaw) return;
		JsonDocument doc;
		try { doc = JsonDocument.Parse(txt); } catch { return; }
		using (doc) {
			var root = doc.RootElement;
			if (root.ValueKind != JsonValueKind.Object) return;
			string ses = "", ctrl = "";
			long counter = 0; int ttl = 0;
			if (root.TryGetProperty("session_id", out var s) && s.ValueKind == JsonValueKind.String) ses = s.GetString() ?? "";
			if (root.TryGetProperty("controller", out var c) && c.ValueKind == JsonValueKind.String) ctrl = (c.GetString() ?? "").Trim();
			if (root.TryGetProperty("counter", out var co) && co.ValueKind == JsonValueKind.Number) co.TryGetInt64(out counter);
			if (root.TryGetProperty("ttl_ms", out var tt) && tt.ValueKind == JsonValueKind.Number) tt.TryGetInt32(out ttl);
			if (ses.Length == 0 || ses != _session) return;
			if (ctrl.Length == 0 || ctrl.Length > 64 || counter <= _lastHeartbeatCounter || ttl < 500 || ttl > 60000) return;
			_lastHeartbeatRaw = txt;
			_lastHeartbeatCounter = counter;
			_leaseRequired = true;
			_leaseActive = true;
			_leaseId = ctrl;
			_leaseTtlMs = ttl;
			_leaseUntilMs = Environment.TickCount64 + ttl;
		}
	}

	void CheckLease()
	{
		if (!_leaseActive || _paused) return;
		if (Environment.TickCount64 <= _leaseUntilMs) return;
		if (_cur != null || _q.Count > 0) {
			Pause("lease-expired");
			Log("paused: lease expired");
		} else {
			_leaseActive = false;
			_leaseId = "";
		}
	}

	void RejectPacket(int seq, string taskId, string why)
	{
		var bad = new Cmd { op = "packet", seq = seq, taskId = taskId };
		Receipt2(bad, "rejected", why);
		Audit("reject-packet", "{\"seq\":" + seq + ",\"reason\":" + J(why) + "}", "rejected");
		Diag("warn", "reject-packet", why, "{\"seq\":" + seq + ",\"task_id\":" + J(taskId) + "}");
		Log("reject packet (" + why + ")");
	}

	void Poll()
	{
		string f = P("cmd.json");
		if (!File.Exists(f)) return;
		string txt;
		try { txt = File.ReadAllText(f, U8); }
		catch { return; }
		if (txt == _last) return;
		_last = txt;
		JsonDocument doc;
		try { doc = JsonDocument.Parse(txt); }
		catch { Diag("warn", "poll-bad-json", "cmd.json 不是合法 JSON，已忽略"); return; }
		using (doc) {
			var root = doc.RootElement;
			if (root.ValueKind != JsonValueKind.Object) return;
			int seq = 0;
			if (root.TryGetProperty("seq", out var se) && se.ValueKind == JsonValueKind.Number) { if (!se.TryGetInt32(out seq)) return; }
			string rsess = "";
			if (root.TryGetProperty("session_id", out var ss) && ss.ValueKind == JsonValueKind.String) rsess = ss.GetString() ?? "";
			string taskId = "";
			if (root.TryGetProperty("task_id", out var ti) && ti.ValueKind == JsonValueKind.String) taskId = (ti.GetString() ?? "").Trim();
			if (taskId.Length == 0) taskId = "legacy-" + seq.ToString(Inv);
			if (rsess.Length == 0 || rsess != _session) {
				var bad = new Cmd { op = "packet", seq = seq, session = rsess, taskId = taskId };
				Receipt2(bad, "rejected", "stale session");
				Audit("reject-session", "{\"seq\":" + seq + ",\"session\":" + J(rsess) + "}", "rejected");
				Log("drop stale session " + rsess);
				return;
			}
			if (seq <= _lastSeq) return;
			_lastSeq = seq;
			try { Wr("seq.txt", seq.ToString(Inv)); } catch { }
			if (taskId.Length > 80) { RejectPacket(seq, "legacy-" + seq.ToString(Inv), "task_id too long"); return; }
			if (_leaseRequired && (!_leaseActive || Environment.TickCount64 > _leaseUntilMs)) {
				_leaseActive = false;
				RejectPacket(seq, taskId, "lease required");
				return;
			}
			if (!root.TryGetProperty("ops", out var ops) || ops.ValueKind != JsonValueKind.Array) return;
			var list = new List<Cmd>();
			foreach (var el in ops.EnumerateArray()) {
				if (el.ValueKind != JsonValueKind.Object) continue;
				var c = Parse(el); c.seq = seq; c.taskId = taskId; list.Add(c);
			}
			if (list.Count > 64) { RejectPacket(seq, taskId, "too many ops (max 64)"); return; }
			if (list.Count > 0 && list[0].op == "clear") { list.RemoveAt(0); StopAll("clear"); }
			int total = list.Count(c => c.op != "resume" && c.op != "pause" && c.op != "stop");
			if (total > 0) {
				if (_tasks.Any(t => t.id == taskId)) { RejectPacket(seq, "legacy-" + seq.ToString(Inv), "duplicate task_id"); return; }
				string title = "";
				if (root.TryGetProperty("title", out var tl) && tl.ValueKind == JsonValueKind.String) title = (tl.GetString() ?? "").Trim();
				if (title.Length > 160) title = title.Substring(0, 160);
				_tasks.Add(new TaskState { id = taskId, title = title, state = "queued", seq = seq, total = total, mode = ModeName });
				PruneTasks();
			}
			foreach (var c in list) {
				if (c.op == "resume") { Receipt2(c, "rejected", "resume requires in-game human confirmation (/bridge resume or config panel)"); Audit("reject-resume", "{\"seq\":" + seq + ",\"task_id\":" + J(c.taskId) + "}", "rejected"); Log("rejected resume (human-confirm-only)"); continue; }
				if (c.op == "pause") { Pause("manual"); Receipt2(c, "success", "paused"); Audit("pause", "{\"reason\":\"manual\"}", "ok"); continue; }
				if (c.op == "stop") { StopAll("stop-requested"); Receipt2(c, "success", "stopped"); Audit("stop", "{\"seq\":" + seq + "}", "ok"); continue; }
				string why;
				if (!Allowed(c, out why)) {
					Receipt2(c, "rejected", why);
					Audit("reject", "{\"op\":" + J(c.op) + ",\"seq\":" + c.seq + ",\"task_id\":" + J(c.taskId) + "}", "rejected");
					Log("rejected " + c.op + " (" + why + ")");
					continue;
				}
				_q.Enqueue(c);
			}
			Log("recv seq " + seq + " ops " + _q.Count);
		}
	}

	void PruneTasks()
	{
		while (_tasks.Count > 64) {
			int idx = _tasks.FindIndex(t => t.state != "queued" && t.state != "active");
			if (idx < 0) break;
			_tasks.RemoveAt(idx);
		}
	}

	static Cmd Parse(JsonElement e)
	{
		try { return ParseCore(e); }
		catch { return new Cmd { op = "__invalid__" }; }
	}

	static Cmd ParseCore(JsonElement e)
	{
		var c = new Cmd();
		if (e.TryGetProperty("op", out var o) && o.ValueKind == JsonValueKind.String) c.op = o.GetString() ?? "";
		if (e.TryGetProperty("x", out var x) && x.ValueKind == JsonValueKind.Number) c.x = x.GetInt32();
		if (e.TryGetProperty("y", out var y) && y.ValueKind == JsonValueKind.Number) c.y = y.GetInt32();
		if (e.TryGetProperty("ms", out var ms) && ms.ValueKind == JsonValueKind.Number) c.ms = ms.GetInt32();
		if (e.TryGetProperty("count", out var cn) && cn.ValueKind == JsonValueKind.Number) c.count = cn.GetInt32();
		if (e.TryGetProperty("range", out var rg) && rg.ValueKind == JsonValueKind.Number) c.range = rg.GetInt32();
		if (e.TryGetProperty("n", out var n) && n.ValueKind == JsonValueKind.Number) c.n = n.GetInt32();
		if (e.TryGetProperty("dx", out var dx) && dx.ValueKind == JsonValueKind.Number) c.dx = dx.GetInt32();
		if (e.TryGetProperty("dy", out var dy) && dy.ValueKind == JsonValueKind.Number) c.dy = dy.GetInt32();
		if (e.TryGetProperty("button", out var bt) && bt.ValueKind == JsonValueKind.String) c.item = bt.GetString() ?? "";
		if (e.TryGetProperty("item", out var it)) c.item = it.GetString() ?? "";
	else if (e.TryGetProperty("name", out var nm) && nm.ValueKind == JsonValueKind.String) c.item = nm.GetString() ?? "";
	else if (e.TryGetProperty("keys", out var ks) && ks.ValueKind == JsonValueKind.Array) {
		var parts = new List<string>();
		foreach (var kv in ks.EnumerateArray()) if (kv.ValueKind == JsonValueKind.String) parts.Add(kv.GetString() ?? "");
		c.item = string.Join(",", parts);
	}
		return c;
	}

	void Reject(Cmd c, string detail)
	{
		var r = new Receipt { seq = c.seq, op = c.op, status = "rejected", reason = detail, tick = _t };
		_receipts.Add(r);
		Audit(c.op, "{1}", "rejected");
		Main.NewText("[bridge] rejected " + c.op + " (" + detail + ")", Color.OrangeRed);
	}

	void Finish(string why)
	{
		_path = null; _pi = 0; _stuckT = 0;
		var cur = _cur;
		_cur = null;
		int opTicks = _opStartTick >= 0 ? Math.Max(0, _t - _opStartTick) : -1;
		long opMs = _opSw != null ? _opSw.ElapsedMilliseconds : -1;
		_opStartTick = -1; _opSw = null;
		// A completed/cancelled assisted walk must release direction immediately;
		// otherwise the remaining hold window carries the player past the target.
		_walkUntil = 0; _walkDir = 0;
		// Releasing the key alone still leaves run inertia. Brake on arrival so
		// the final position (not just the receipt tick) matches the requested tile.
		if (cur != null && cur.op == "walk") {
			var pWalk = Main.LocalPlayer;
			if (pWalk != null) pWalk.velocity.X = 0f;
		}
		if (cur != null) {
			string st = "success";
			if (why.StartsWith("limit") || why.Contains("timeout")) st = "timeout";
			else if (why.StartsWith("unreachable") || why.StartsWith("cant ") || why.StartsWith("solid") || why.StartsWith("bad ") || why.StartsWith("oob")
				|| why.StartsWith("not ") || why.StartsWith("out of ") || why.StartsWith("no ") || why.StartsWith("stuck")
				|| why.StartsWith("empty hand") || why.StartsWith("lava below") || why.StartsWith("save world err")) st = "failed";
			else if (why.StartsWith("rejected") || why.Contains("dev only")) st = "rejected";
			var post = CaptureSnap();
			if (st == "success" && cur.op == "tp") {
				var p0 = Main.LocalPlayer;
				float tx = cur.x * 16f + 8f, ty = cur.y * 16f + 8f;
				if (p0 == null || Math.Abs(p0.Center.X - tx) > 24f || Math.Abs(p0.Center.Y - ty) > 24f) {
					st = "failed"; why += " (postcheck: not at target)";
				}
			}
			if (st == "success" && cur.op == "mine" && _proofKind == "tile") {
				bool has = WorldGen.InWorld(_proofX, _proofY, 2) && Main.tile[_proofX, _proofY].HasTile;
				if (!(_proofHad && !has)) { st = "failed"; why += " (postcheck: tile not removed)"; }
			}
			if (st == "success") _failStreak = 0;
			else if (st != "rejected") _failStreak++;
			string ev = BuildEvidence(cur, _pre, post);
			Receipt2(cur, st, why, ev, opTicks, opMs);
			if (st != "success") Emit("op", "{\"op\":" + J(cur.op) + ",\"status\":" + J(st) + ",\"reason\":" + J(why) + "}");
			if (st != "success") Diag(st == "rejected" ? "info" : "warn", "op-" + st, cur.op + ": " + why, "{\"op\":" + J(cur.op) + ",\"seq\":" + cur.seq + ",\"task_id\":" + J(cur.taskId) + "}");
			Log("done " + cur.op + " (" + why + ")");
			Audit(cur.op, "{\"seq\":" + cur.seq + ",\"task_id\":" + J(cur.taskId) + "}", st);
			if (_failStreak >= 3) Pause("fail-streak-3");
		}
		_status = _paused ? "paused:" + _pauseReason : "idle";
	}

	void Step()
	{
		if (_t % 60 == 0) PollAck();
		if (_auditBroken) { _q.Clear(); _cur = null; if (!_paused) Pause("audit-broken"); return; }
		if (_paused) { _q.Clear(); _cur = null; return; }
		if (_cur != null && _cur.op == "clear") { _q.Clear(); Finish("cleared"); return; }
		if (_cur == null) {
			if (_q.Count == 0) return;
			_cur = _q.Dequeue();
			// 执行前第二道确定性检查：排队时的结论不算数，状态已变或风险不明的一律拒绝。
			if (!Precheck(_cur, out string pw)) {
				var bad = _cur; _cur = null;
				Receipt2(bad, "rejected", pw);
				Audit("precheck", "{\"op\":" + J(bad.op) + ",\"seq\":" + bad.seq + ",\"task_id\":" + J(bad.taskId) + "}", "rejected");
				Log("precheck rejected " + bad.op + " (" + pw + ")");
				Emit("op", "{\"op\":" + J(bad.op) + ",\"status\":\"rejected\",\"reason\":" + J(pw) + "}");
				return;
			}
			_opStartTick = _t;
			_opSw = Stopwatch.StartNew();
			_proofKind = ""; _proofX = _proofY = 0; _proofHad = false;
			var tk = _tasks.FirstOrDefault(x => x.id == _cur.taskId);
			if (tk != null) {
				if (tk.state == "queued") { tk.state = "active"; tk.startedTick = _t; tk.wallStartMs = Environment.TickCount64; }
				tk.lastOp = _cur.op;
			}
			_cyc = 0; _cd = 0; _stuck = 0; _mineTry = 0;
			_prevX = Main.LocalPlayer.Center.X;
			_pre = CaptureSnap();
			_status = _cur.op + (_cur.item.Length > 0 ? ":" + _cur.item : "");
			return;
		}
		_cyc++;
		switch (_cur.op) {
			case "walk": DoWalk(_cur); break;
			case "jump": _jumpUntil = _t + Math.Max(15, _cur.ms / 15); Finish("jump " + _cur.ms); break;
			case "climb": _climbUntil = _t + Math.Max(1, _cur.ms / 15); Finish("climb " + _cur.ms); break;
			case "cursor": {
				_cursorX = _cur.x; _cursorY = _cur.y;
				_cursorUntil = _t + Math.Max(1, (_cur.ms > 0 ? _cur.ms : 600) / 15);
				Finish("cursor " + _cur.x + "," + _cur.y);
				break;
			}
			case "click": {
				string btn = (_cur.item ?? "right").Trim().ToLower();
				if (btn != "left" && btn != "right") { Finish("bad button '" + _cur.item + "'"); break; }
				_cursorX = _cur.x; _cursorY = _cur.y;
				int hold = _cur.ms > 0 ? _cur.ms : 90;
				_cursorUntil = _t + Math.Max(1, hold / 15);
				_clickUntil = _cursorUntil;
				_clickRight = btn == "right";
				Finish("click " + btn + " " + _cur.x + "," + _cur.y);
				break;
			}
			case "hold": {
				var kk = (_cur.item ?? "").Split(new[]{','}, StringSplitOptions.RemoveEmptyEntries);
				var okKeys = new List<string>();
				foreach (var raw in kk) {
					var s2 = (raw ?? "").Trim().ToLower();
					if (s2 == "left" || s2 == "right" || s2 == "jump" || s2 == "up" || s2 == "down" || s2 == "use") okKeys.Add(s2);
				}
				if (okKeys.Count == 0) { Finish("bad keys '" + _cur.item + "'"); break; }
				_holdKeys = okKeys.ToArray();
				_holdUntil = _t + Math.Max(1, _cur.ms / 15);
				Finish("hold " + string.Join(",", _holdKeys));
				break;
			}
			case "mine": DoMineOne(_cur.x, _cur.y, true); break;
			case "dig": DoDig(_cur); break;
			case "digdown": DoDigDown(_cur); break;
			case "scoop": DoScoop(_cur); break;
			case "tp": DoTp(_cur); break;
			case "use": DoUse(_cur); break;
			case "bridge": DoBridge(_cur); break;
			case "exit": WorldGen.SaveAndQuit(); break;
			case "probe": DoProbe(_cur); break;
			case "pickup": DoPickup(_cur); break;
			case "iteminfo": DoItemInfo(_cur); break;
			case "goto": DoGoto(_cur); break;
			case "nav": DoNav(_cur); break;
			case "heal": DoHeal(_cur); break;
			case "equip": DoEquip(_cur); break;
			case "find": DoFind(_cur); break;
			case "lootnear": DoLootNear(_cur); break;
			case "placewall": DoPlaceWall(_cur); break;
			case "recipes": DoRecipes(_cur); break;
			case "buffself": DoBuffSelf(_cur); break;
			case "save": DoSave(_cur); break;
			case "drop": DoDrop(_cur); break;
			case "smite": DoSmite(_cur); break;
			case "spawn": DoSpawn(_cur); break;
			case "invasion": Main.StartInvasion(_cur.n > 0 ? _cur.n : 4); Finish("invasion " + (_cur.n > 0 ? _cur.n : 4)); break;
			case "god": _god = _cur.n != 0; Finish("god " + _god); break;
			case "hover": _hover = _cur.n != 0; Finish("hover " + _hover); break;
			case "chestitems": DoChestItems(_cur); break;
			case "place": DoPlace(_cur); break;
			case "attack": DoAttack(_cur); break;
			case "select": DoSelect(_cur); break;
			case "craft": DoCraft(_cur); break;
			case "buff": DoBuff(_cur); break;
			case "wait": if (_cyc >= Math.Max(1, _cur.ms / 15)) Finish("waited"); break;
			case "scan": DoScan(_cur); break;
			case "observe": WriteState(); Finish("observed"); break;
			case "say": Main.NewText(_cur.item); Finish("said"); break;
			default: Finish("bad unknown " + _cur.op); break;
		}
		if (_cur != null) {
			int lim = 900;
			if (_cur.op == "digdown") lim = Math.Max(300, _cur.n * 40);
			else if (_cur.op == "walk" || _cur.op == "attack" || _cur.op == "pickup" || _cur.op == "wait") lim = Math.Max(60, (_cur.ms > 0 ? _cur.ms : 3000) / 15);
			else if (_cur.op == "goto") lim = 1800;
			if (_cyc > lim) Finish("limit " + _cyc);
		}
	}

	public static void HandleCommand(string[] args)
	{
		var b = Instance;
		if (b == null) return;
		string a = args.Length > 0 ? args[0].ToLowerInvariant() : "status";
		switch (a) {
			case "dev": if (b._dev) Main.NewText("[bridge] already DEV", Color.Yellow); else b.SetMode(true); break;
			case "play": if (!b._dev) Main.NewText("[bridge] already PLAY", Color.Yellow); else b.SetMode(false); break;
			case "learning": b.SetMode(2); Main.NewText("[bridge] mode=LEARNING", Color.LightSkyBlue); break;
			case "coding": b.SetMode(1); Main.NewText("[bridge] mode=CODING", Color.LightSkyBlue); break;
			case "pause": b.Pause("manual"); break;
			case "resume": if (b._paused) b.TogglePause(); else Main.NewText("[bridge] not paused", Color.Yellow); break;
			default:
				Main.NewText("[bridge] mode=" + (b._dev ? "DEV" : "PLAY") + " paused=" + b._paused + " session=" + b._session + " fail=" + b._failStreak, Color.LightSkyBlue);
				break;
		}
	}

	void Receipt2(Cmd c, string status, string reason, string evidence = "{}", int elapsedTicks = -1, long elapsedMs = -1)
	{
		_receipts.Add(new Receipt { seq = c.seq, op = c.op, status = status, reason = reason, tick = _t, taskId = c.taskId, evidence = string.IsNullOrEmpty(evidence) ? "{}" : evidence, risk = RiskName(c.op), elapsedTicks = elapsedTicks, elapsedMs = elapsedMs });
		if (c.op != "packet" && c.taskId.Length > 0) UpdateTask(c, status, reason);
		if (_receipts.Count > 200 && !_paused) Pause("receipt-backlog");
	}

	void UpdateTask(Cmd c, string status, string reason)
	{
		var t = _tasks.FirstOrDefault(x => x.id == c.taskId);
		if (t == null || t.state == "done" || t.state == "failed" || t.state == "stopped") return;
		t.completed++;
		t.lastOp = c.op; t.lastReason = reason; t.lastResult = status;
		if (status == "success") t.ok++;
		else if (status == "stopped") t.stopped++;
		else t.failed++;
		if (t.completed >= t.total) {
			t.endedTick = _t;
			t.wallMs = t.wallStartMs > 0 ? Math.Max(0, Environment.TickCount64 - t.wallStartMs) : 0;
			if (t.stopped > 0) { t.state = "stopped"; t.reason = reason; }
			else if (t.failed > 0) { t.state = "failed"; t.reason = reason; }
			else { t.state = "done"; t.reason = ""; }
			Emit("task", "{\"id\":" + J(t.id) + ",\"state\":" + J(t.state) + "}");
		}
	}

	Snap CaptureSnap()
	{
		var s = new Snap { tick = _t };
		var p = Main.LocalPlayer;
		if (p == null) return s;
		s.px = p.Center.X; s.py = p.Center.Y;
		s.hp = p.statLife; s.hpMax = p.statLifeMax2;
		s.mp = p.statMana; s.mpMax = p.statManaMax2;
		s.held = p.HeldItem != null ? (p.HeldItem.Name ?? "") : "";
		if (p.inventory != null) {
			for (int i = 0; i < p.inventory.Length; i++) {
				var it = p.inventory[i];
				if (it != null && !it.IsAir) s.inv += it.stack;
			}
		}
		if (Main.npc != null) {
			for (int i = 0; i < Main.npc.Length; i++) {
				var n = Main.npc[i];
				if (n == null || !n.active || n.life <= 0 || n.friendly || n.townNPC || n.dontTakeDamage) continue;
				s.hostileCount++; s.hostileHp += n.life;
			}
		}
		return s;
	}

	string SnapJson(Snap s)
	{
		return "{\"tick\":" + s.tick + ",\"px\":" + F(s.px) + ",\"py\":" + F(s.py)
			+ ",\"hp\":" + s.hp + ",\"hpMax\":" + s.hpMax + ",\"mp\":" + s.mp + ",\"mpMax\":" + s.mpMax
			+ ",\"inv\":" + s.inv + ",\"hostileCount\":" + s.hostileCount + ",\"hostileHp\":" + s.hostileHp
			+ ",\"held\":" + J(s.held) + "}";
	}

	string BuildEvidence(Cmd c, Snap a, Snap b)
	{
		var sb = new StringBuilder();
		sb.Append("{\"op\":").Append(J(c.op));
		sb.Append(",\"before\":").Append(a == null ? "null" : SnapJson(a));
		sb.Append(",\"after\":").Append(b == null ? "null" : SnapJson(b));
		var checks = new List<string>();
		if (a != null && b != null) {
			int invD = b.inv - a.inv;
			sb.Append(",\"delta\":{\"dx\":").Append(F(b.px - a.px)).Append(",\"dy\":").Append(F(b.py - a.py))
				.Append(",\"hp\":").Append(b.hp - a.hp).Append(",\"mp\":").Append(b.mp - a.mp)
				.Append(",\"inv\":").Append(invD).Append(",\"hostileCount\":").Append(b.hostileCount - a.hostileCount)
				.Append(",\"hostileHp\":").Append(b.hostileHp - a.hostileHp).Append("}");
			checks.Add("{\"name\":\"moved\",\"ok\":" + (Math.Abs(b.px - a.px) > 0.5f || Math.Abs(b.py - a.py) > 0.5f ? "true" : "false") + "}");
			checks.Add("{\"name\":\"hp_changed\",\"ok\":" + (b.hp != a.hp ? "true" : "false") + "}");
			checks.Add("{\"name\":\"hostile_hp_decreased\",\"ok\":" + (b.hostileHp < a.hostileHp ? "true" : "false") + "}");
			checks.Add("{\"name\":\"inventory_changed\",\"ok\":" + (invD != 0 ? "true" : "false") + "}");
		}
		if (c.op == "tp") {
			bool at = b != null && Math.Abs(b.px - (c.x * 16f + 8f)) <= 24f && Math.Abs(b.py - (c.y * 16f + 8f)) <= 24f;
			checks.Add("{\"name\":\"at_target\",\"ok\":" + (at ? "true" : "false") + "}");
		}
		if (c.op == "mine" && _proofKind == "tile") {
			bool has = WorldGen.InWorld(_proofX, _proofY, 2) && Main.tile[_proofX, _proofY].HasTile;
			bool removed = _proofHad && !has;
			sb.Append(",\"tile\":{\"x\":").Append(_proofX).Append(",\"y\":").Append(_proofY)
				.Append(",\"had\":").Append(_proofHad ? "true" : "false").Append(",\"removed\":").Append(removed ? "true" : "false").Append("}");
			checks.Add("{\"name\":\"tile_removed\",\"ok\":" + (removed ? "true" : "false") + "}");
		}
		sb.Append(",\"checks\":[").Append(string.Join(",", checks.ToArray())).Append("]}");
		return sb.ToString();
	}

	void StopOne(Cmd c, string reason, bool active)
	{
		Snap before = active ? _pre : null;
		var after = CaptureSnap();
		int opTicks = active && _opStartTick >= 0 ? Math.Max(0, _t - _opStartTick) : -1;
		long opMs = active && _opSw != null ? _opSw.ElapsedMilliseconds : -1;
		_receipts.Add(new Receipt { seq = c.seq, op = c.op, status = "stopped", reason = reason, tick = _t, taskId = c.taskId, evidence = BuildEvidence(c, before, after), risk = RiskName(c.op), elapsedTicks = opTicks, elapsedMs = opMs });
		UpdateTask(c, "stopped", reason);
		Audit(c.op, "{\"seq\":" + c.seq + ",\"task_id\":" + J(c.taskId) + "}", "stopped");
		Log("stopped " + c.op + " (" + reason + ")");
	}

	void StopAll(string reason)
	{
		bool any = false;
		if (_cur != null) {
			var c0 = _cur; _cur = null; any = true;
			StopOne(c0, reason, true);
		}
		while (_q.Count > 0 && _cur == null) {
			var c0 = _q.Dequeue(); any = true;
			StopOne(c0, reason, false);
		}
		_pre = null; _proofKind = "";
		_opStartTick = -1; _opSw = null;
		if (any) { ClearTransient(); _status = _paused ? "paused:" + _pauseReason : "idle"; }
	}

	bool Allowed(Cmd c, out string why)
	{
		why = "";
		if (_auditBroken) { why = "audit-broken"; return false; }
		if (_mode == 2) { why = "learning: passive only"; return false; }
		if (c.op == "resume") { why = "resume requires in-game human confirmation"; return false; }
		if (_paused && c.op != "pause" && c.op != "observe") { why = "paused:" + _pauseReason; return false; }
		if (!_dev && DevOps.Contains(c.op)) { why = "dev only"; return false; }
		if (!_dev && (c.op == "hold" || c.op == "use" || c.op == "dig")) { why = "play: synth input only in coding/dev"; return false; }
		if (!_dev && (c.op == "find" || c.op == "scan" || c.op == "nav")) {
			int cap = c.op == "nav" ? 40 : 40;
			c.range = c.range <= 0 ? cap : Math.Min(c.range, cap);
		}
		if (!_dev && c.op == "hover") { why = "dev only"; return false; }
		return true;
	}

	static string RiskName(string op)
	{
		switch (op) {
			case "wait": case "observe": case "say": case "select": case "walk": case "jump": case "climb":
			case "goto": case "pickup": case "heal": case "info": case "iteminfo": case "recipes": case "probe": case "cursor":
				return "low";
			case "mine": case "place": case "placewall": case "attack": case "craft": case "use": case "hold":
			case "equip": case "drop": case "find": case "scan": case "nav": case "buff": case "bridge": case "click":
				return "medium";
			case "tp": case "god": case "smite": case "scoop": case "spawn": case "invasion": case "lootnear":
			case "chestitems": case "save": case "exit": case "hover": case "digdown": case "dig": case "buffself":
				return "high";
			case "pause": case "stop": case "clear": case "resume":
				return "control";
			default:
				return "";
		}
	}

	// 第二道确定性检查：未知风险 / 审计坏 / 暂停 / 权限不满足 / 坐标越界，缺省拒绝。
	bool Precheck(Cmd c, out string why)
	{
		why = "";
		string risk = RiskName(c.op);
		if (risk.Length == 0) { why = "unknown risk"; return false; }
		if (_auditBroken) { why = "audit-broken"; return false; }
		if (_paused) { why = "paused:" + _pauseReason; return false; }
		if (!Allowed(c, out why)) return false;
		if (risk == "high" && !_dev) { why = "risk-high requires dev"; return false; }
		bool coordOp = c.op == "mine" || c.op == "place" || c.op == "placewall" || c.op == "tp"
			|| c.op == "dig" || c.op == "scoop" || c.op == "bridge" || c.op == "cursor" || c.op == "click";
		if (coordOp && !WorldGen.InWorld(c.x, c.y, 2)) { why = "risk-" + risk + ": coordinates outside world"; return false; }
		return true;
	}

	void TogglePause()
	{
		if (_paused) {
			if (_receipts.Count > 200) { int drop = _receipts.Count - 50; _receipts.RemoveRange(0, drop); Audit("trim-receipts", "{\"dropped\":" + drop + "}", "ok"); }
			_paused = false; _pauseReason = ""; _q.Clear(); Audit("unpause", "{}", "ok"); Emit("resumed"); Main.NewText("[bridge] AI resumed (PLAY keeps current mode)", Color.LightGreen); }
		else Pause("manual");
	}

	void Pause(string reason)
	{
		if (_paused && _pauseReason == reason) return;
		bool wasPaused = _paused;
		_paused = true; _pauseReason = reason;
		StopAll(reason);
		_status = "paused:" + reason; ClearTransient();
		Audit("pause", "{\"reason\":\"" + reason + "\"}", "ok");
		Diag("warn", "pause", "AI paused: " + reason, "{\"reason\":" + J(reason) + "}");
		Emit("paused", "{\"reason\":" + J(reason) + "}");
		if (!wasPaused) Main.NewText("[bridge] AI paused: " + reason, Color.OrangeRed);
	}

	void ToggleModeRequest()
	{
		if (_modeConfirm > 0 && _t <= _modeConfirm) { _modeConfirm = 0; SetMode(!_dev); return; }
		_modeConfirm = _t + 180;
		Main.NewText("[bridge] press " + AgentBridgeMod.KeyLabel(AgentBridgeMod.KeyMode, "F8") + " again within 3s to switch to " + (_dev ? "PLAY" : "DEV"), Color.Yellow);
	}

	void ClearTransient()
	{
		_god = false; _hover = false;
		_jumpUntil = 0; _holdUntil = 0; _holdKeys = new string[0];
		_cursorUntil = 0; _clickUntil = 0; _clickRight = false;
		_walkUntil = 0; _walkDir = 0; _climbUntil = 0; _path = null; _pi = 0; _stuckT = 0;
	}

	void UseItemInput(string nm, int n)
	{
		var p = Main.LocalPlayer;
		for (int i = 0; i < 10; i++) {
			var it = p.inventory[i];
			if (it == null || it.IsAir) continue;
			if (!string.Equals(ItemName(it.type), nm, StringComparison.OrdinalIgnoreCase)) continue;
			SelectSlot(p, i);
			_holdKeys = new[] { "use" };
			_holdUntil = _t + 60;
			Finish("using " + it.Name);
			return;
		}
		for (int i = 10; i < 50; i++) {
			var it = p.inventory[i];
			if (it == null || it.IsAir) continue;
			if (!string.Equals(ItemName(it.type), nm, StringComparison.OrdinalIgnoreCase)) continue;
			Finish(nm + " is in backpack, not hotbar — move it to hotbar 1-0 first");
			return;
		}
		Finish("not found " + nm);
	}

	void SetMode(int m)
	{
		FlushLearn();
		StopAll("mode-change");
		_mode = m; _dev = (m == 3); _learning = (m == 2);
		// 切模式不清安全暂停（fail-closed）：暂停保留到游戏内人工确认恢复。
		_q.Clear(); _cur = null; _failStreak = 0;
		ClearTransient();
		Audit("mode", "{\"to\":\"" + ModeName + "\"}", "ok");
		Emit("mode", "{\"to\":" + J(ModeName) + "}");
		Main.NewText("[bridge] mode = " + ModeName, _dev ? Color.OrangeRed : Color.LightGreen);
	}

	void SetMode(bool dev) { SetMode(dev ? 3 : 0); }

	static string Sha(string s)
	{
		using var sha = SHA256.Create();
		return Convert.ToHexString(sha.ComputeHash(Encoding.UTF8.GetBytes(s))).ToLowerInvariant();
	}

	void Audit(string op, string argsJson, string result)
	{
		try {
			try { var fi0 = new FileInfo(P("audit.log")); if (_auditLen >= 0 && fi0.Exists && fi0.Length != _auditLen) { _auditBroken = true; _q.Clear(); _cur = null; Pause("audit-tampered"); return; } } catch { }
			string body = "{\"t\":" + _t + ",\"real\":\"" + DateTime.Now.ToString("o") + "\",\"mode\":\"" + ModeName +
				"\",\"session\":\"" + _session + "\",\"op\":\"" + op + "\",\"args\":" + argsJson + ",\"result\":\"" + result + "\",\"prev\":\"" + _auditPrev.Trim('"') + "\"}";
			string h = Sha(body);
			Ap("audit.log", body.Substring(0, body.Length - 1) + ",\"hash\":\"" + h + "\"}\n");
			try { _auditLen = new FileInfo(P("audit.log")).Length; } catch { }
			_auditPrev = h;
		} catch { _auditBroken = true; _q.Clear(); _cur = null; Pause("audit-write-failed"); }
	}

	void LoadAuditTail()
	{
		try {
			string f = P("audit.log");
			if (!File.Exists(f)) return;
			string prev = null;
			bool first = true;
			int bad = 0, n = 0;
			foreach (var ln in File.ReadLines(f)) {
				if (ln.Trim().Length == 0) continue;
				n++;
				int i = ln.LastIndexOf("\",\"hash\":\"", StringComparison.Ordinal);
				if (i < 0) { bad++; continue; }
				string body = ln.Substring(0, i + 1) + "}";
				string h = ln.Substring(i + 10).TrimEnd('}', '"');
				if (Sha(body) != h) bad++;
				if (!first && ln.IndexOf("\"prev\":\"" + prev.Trim('"') + "\"", StringComparison.Ordinal) < 0) bad++;
				first = false;
				prev = h;
				_auditPrev = h;
			}
			if (bad > 0) { Diag("error", "audit-load", "audit.log 校验失败 " + bad + "/" + n + " 行"); _auditBroken = true; Pause("audit-broken"); Main.NewText("[bridge] AUDIT BROKEN (" + bad + "/" + n + ") - paused", Color.Red); }
		} catch { Diag("error", "audit-load", "audit.log 读取失败"); _auditBroken = true; Pause("audit-unreadable"); }
	}

	void PollAck()
	{
		try {
			string f = P("ack.json");
			if (!File.Exists(f)) return;
			using var d = JsonDocument.Parse(File.ReadAllText(f));
			if (d.RootElement.TryGetProperty("ack", out var a) && a.ValueKind == JsonValueKind.Number) {
				int v = a.GetInt32();
				if (v > _lastAck) { _lastAck = v; _receipts.RemoveAll(r => r.seq <= v); }
			}
		} catch { }
	}

	// ---------- movement ----------
	void DoWalk(Cmd c)
	{
		var p = Main.LocalPlayer;
		float tx = c.x * 16f + 8f;
		float dx = tx - p.Center.X;
		if (Math.Abs(dx) < 2f) { Finish("arrived"); return; }
		int dir = Math.Sign(dx);
		WalkX(dir);
		if (_cyc > Math.Max(1, (c.ms > 0 ? c.ms : 3000) / 15)) Finish("timeout");
	}

	void WalkX(int dir)
	{
		if (!_dev) { _walkDir = dir; _walkUntil = _t + 40; return; }
		var p = Main.LocalPlayer;
		p.direction = dir;
		p.controlLeft = false; p.controlRight = false;
		p.velocity.X = dir * 3.6f;
		Vector2 probe = new Vector2(p.Center.X + dir * 22f - 8f, p.position.Y + p.height - 16f);
		bool wall = Collision.SolidCollision(probe, 16, 16);
		if (p.velocity.Y == 0f && (wall || _stuck > 18)) {
			p.velocity.Y = -7.9f;
			p.position.Y -= 2f;
			_stuck = 0;
		}
		if (Math.Abs(p.Center.X - _prevX) < 0.25f) _stuck++;
		else _stuck = 0;
		_prevX = p.Center.X;
	}

	bool MineStep(int tx, int ty)
	{
		var p = Main.LocalPlayer;
		if (!WorldGen.InWorld(tx, ty, 10)) { Finish("oob"); return true; }
		Tile t = Main.tile[tx, ty];
		if (!t.HasTile) return true;
		float dxT = Math.Abs(p.Center.X - (tx * 16f + 8f)) / 16f;
		float dyT = Math.Abs(p.Center.Y - (ty * 16f + 8f)) / 16f;
		if (Math.Max(dxT, dyT) > 6.0f) {
			if (dxT > 1.0f && dyT < 3.5f) WalkX(Math.Sign(tx * 16f + 8f - p.Center.X));
			else if (_cyc > 900) { Finish("unreachable"); return true; }
			return false;
		}
		if (!_dev) {
			var held = p.HeldItem;
			if (held == null || held.IsAir || (held.pick <= 0 && held.axe <= 0 && held.hammer <= 0)) {
				bool bagTool = false;
				for (int i = 10; i < 50; i++) {
					var it = p.inventory[i];
					if (it != null && !it.IsAir && (it.pick > 0 || it.axe > 0 || it.hammer > 0)) { bagTool = true; break; }
				}
				Finish(bagTool ? "not holding a tool — a tool is in backpack, not hotbar; move it to hotbar 1-0 first" : "not a tool — select a pickaxe/axe/hammer first (hotbar 1-0)");
				return true;
			}
			Main.mouseX = (int)(tx * 16 + 8 - Main.screenPosition.X);
			Main.mouseY = (int)(ty * 16 + 8 - Main.screenPosition.Y);
			p.controlUseItem = true;
			if (_cyc > 900) { Finish("timeout mining " + TileName(t.TileType)); return true; }
			return false;
		}
		if (_cd > 0) { _cd--; return false; }
		_cd = 4;
		WorldGen.KillTile(tx, ty, false, false, false);
		if (!Main.tile[tx, ty].HasTile) return true;
		if (++_mineTry > 20) { Finish("cant mine " + TileName(Main.tile[tx, ty].TileType)); return true; }
		return false;
	}

	void DoMineOne(int tx, int ty, bool allowApproach)
	{
		_proofKind = "tile"; _proofX = tx; _proofY = ty;
		_proofHad = WorldGen.InWorld(tx, ty, 2) && Main.tile[tx, ty].HasTile;
		if (!_proofHad) { Finish("no tile at target"); return; }
		if (MineStep(tx, ty)) Finish("mined");
	}

	void DoDig(Cmd c)
	{
		int n = Math.Max(1, c.n > 0 ? c.n : 1);
		for (int i = 0; i < n; i++) {
			int tx = c.x + i * c.dx;
			int ty = c.y + i * c.dy;
			if (!WorldGen.InWorld(tx, ty, 10)) break;
			if (!Main.tile[tx, ty].HasTile) continue;
			if (!MineStep(tx, ty)) return;
		}
		Finish("dug");
	}

	void DoPlaceWall(Cmd c)
	{
		int id;
		if (!ItemID.Search.TryGetId(c.item, out id) || id <= 0) { Finish("bad item"); return; }
		var proto = new Item();
		proto.SetDefaults(id);
		if (proto.createWall <= 0) { Finish("not a wall"); return; }
		int n = Math.Max(1, c.count > 0 ? c.count : 1);
		var p = Main.LocalPlayer;
		int done = 0;
		for (int i = 0; i < n; i++) {
			int tx = c.x + i * (c.dx == 0 ? 1 : c.dx);
			int ty = c.y + i * c.dy;
			if (!WorldGen.InWorld(tx, ty, 10)) break;
			if (Main.tile[tx, ty].WallType > 0) continue;
			if (CountItem(p, id) <= 0) { Finish("out of " + c.item + " placed " + done); return; }
			WorldGen.PlaceWall(tx, ty, proto.createWall, false);
			p.ConsumeItem(id);
			done++;
		}
		Finish("wall " + done);
	}

	void DoPlace(Cmd c)
	{
		int id;
		if (!ItemID.Search.TryGetId(c.item, out id) || id <= 0) { Finish("bad item"); return; }
		var proto = new Item();
		proto.SetDefaults(id);
		int tileType = proto.createTile;
		if (tileType < 0) { Finish("not placeable"); return; }
		int n = Math.Max(1, c.count > 0 ? c.count : 1);
		var p = Main.LocalPlayer;
		for (int i = 0; i < n; i++) {
			int tx = c.x + i * (c.dx == 0 ? 1 : c.dx);
			int ty = c.y + i * c.dy;
			if (!WorldGen.InWorld(tx, ty, 10)) break;
			bool okSpot = false;
			for (int oy = 0; oy >= -1 && !okSpot; oy--) {
				for (int ox = 0; ox <= 1 && !okSpot; ox++) {
					if (!WorldGen.InWorld(tx + ox, ty + oy, 10)) continue;
					if (!Main.tile[tx + ox, ty + oy].HasTile) { tx += ox; ty += oy; okSpot = true; }
				}
			}
			if (!okSpot) continue;
			if (CountItem(p, id) <= 0) { Finish("out of " + c.item); return; }
			if (Math.Max(Math.Abs(p.Center.X / 16f - tx), Math.Abs(p.Center.Y / 16f - ty)) > 6.0f) {
				WalkX(Math.Sign(tx * 16f + 8f - p.Center.X));
				return;
			}
			if (!_dev) {
				if (p.HeldItem == null || p.HeldItem.type != id) {
					int slot = -1;
					for (int k = 0; k < 10; k++) if (p.inventory[k] != null && !p.inventory[k].IsAir && p.inventory[k].type == id) { slot = k; break; }
					if (slot >= 0) SelectSlot(p, slot);
					else {
						bool inBag = false;
						for (int k = 10; k < 50; k++) if (p.inventory[k] != null && !p.inventory[k].IsAir && p.inventory[k].type == id) { inBag = true; break; }
						Finish(inBag ? c.item + " is in backpack, not hotbar — move it to hotbar 1-0 first" : "out of " + c.item);
						return;
					}
				}
				Main.mouseX = (int)(tx * 16 + 8 - Main.screenPosition.X);
				Main.mouseY = (int)(ty * 16 + 8 - Main.screenPosition.Y);
				p.controlUseItem = true;
				if (_cyc > 300) { Finish("timeout placing"); return; }
				return;
			}
			WorldGen.PlaceTile(tx, ty, tileType, false, true, -1, proto.placeStyle);
			p.ConsumeItem(id);
		}
		Finish("placed");
	}

	// ---------- combat ----------
	void DoAttack(Cmd c)
	{
		var p = Main.LocalPlayer;
		Item it = p.HeldItem;
		if (it == null || it.IsAir) { Finish("no weapon"); return; }
		if (!_dev && it.damage <= 0 && it.shoot <= 0) { Finish("not a weapon — select a weapon in hotbar 1-0 first"); return; }
		int rc = c.range > 0 ? c.range : 40;
		if (!_dev) rc = Math.Min(rc, 40);
		int rangePx = Math.Max(4, rc) * 16;
		NPC target = null;
		float best = rangePx;
		foreach (var npc in Main.npc) {
			if (!npc.active || npc.life <= 0) continue;
			if (npc.friendly || npc.townNPC || npc.dontTakeDamage) continue;
			// 小动物（critter，catchItem>0）也是合法目标：玩家用武器可以打它；普通友军/城镇 NPC 仍然跳过。
			if (npc.damage <= 0 && !npc.boss && npc.catchItem <= 0) continue;
			if (!_dev) { int nx = (int)(npc.Center.X / 16f), ny = (int)(npc.Center.Y / 16f); if (!WorldGen.InWorld(nx, ny, 2) || Main.Map[nx, ny].Light <= 0.01f) continue; }
			float d = Vector2.Distance(npc.Center, p.Center);
			if (d < best) { best = d; target = npc; }
		}
		if (target != null) {
			int dir = target.Center.X > p.Center.X ? 1 : -1;
			p.direction = dir;
			if (!_dev) {
				Main.mouseX = (int)(target.Center.X - Main.screenPosition.X);
				Main.mouseY = (int)(target.Center.Y - Main.screenPosition.Y);
				p.controlUseItem = true;
				p.controlUseTile = false;
				if (best > 96f) WalkX(dir);
			}
			else if (_cd <= 0) {
				int dmg = Math.Max(1, p.GetWeaponDamage(it));
				float kb = p.GetWeaponKnockback(it, it.knockBack);
				if (it.shoot > 0) {
					Vector2 vel = Vector2.Normalize(target.Center - p.Center) * it.shootSpeed;
					Projectile.NewProjectile(p.GetSource_ItemUse(it), p.Center, vel, it.shoot, dmg, kb, p.whoAmI);
					if (best < 600f) target.SimpleStrikeNPC(dmg, dir, Main.rand.Next(100) < p.GetWeaponCrit(it), kb, it.DamageType);
				}
				else if (it.useAmmo > 0) {
					int ammoType = -1, ammoDmg = 0, ammoProj = 0;
					float ammoSpeed = it.shootSpeed > 0 ? it.shootSpeed : 12f;
					for (int i = 0; i < 50; i++) {
						var a = p.inventory[i];
						if (a == null || a.IsAir) continue;
						if (a.ammo == it.useAmmo) { ammoType = a.type; ammoDmg = a.damage; ammoProj = a.shoot; if (a.shootSpeed > 0) ammoSpeed = a.shootSpeed; break; }
					}
					if (ammoProj > 0) {
						Vector2 vel = Vector2.Normalize(target.Center - p.Center) * ammoSpeed;
						Projectile.NewProjectile(p.GetSource_ItemUse(it), p.Center, vel, ammoProj, dmg + ammoDmg, kb, p.whoAmI);
						p.ConsumeItem(ammoType);
					}
					else if (best < 220f) {
						target.SimpleStrikeNPC(dmg, dir, Main.rand.Next(100) < p.GetWeaponCrit(it), kb, it.DamageType);
					}
				}
				else if (best < 220f) {
					target.SimpleStrikeNPC(dmg, dir, Main.rand.Next(100) < p.GetWeaponCrit(it), kb, it.DamageType);
				}
				else {
					p.velocity.X = dir * 3.6f;
					if (p.velocity.Y == 0f) p.velocity.Y = -6f;
					WalkX(dir);
				}
				_cd = Math.Max(4, it.useTime);
			}
			else _cd--;
		}
		else if (best <= 0 || target == null) {
			// no enemy in range: short hold
		}
		if (c.count > 0 && target != null) {
			float minDist = c.count * 16f;
			if (best < minDist) WalkX(target.Center.X > p.Center.X ? -1 : 1);
		}
		if (_cyc % 90 == 0 && p.statLife * 100 < p.statLifeMax2 * 55) TryHeal(p);
		if (_cyc > Math.Max(15, (c.ms > 0 ? c.ms : 3000) / 15)) Finish("attack done");
	}

	// ---------- inventory ----------
	static int CountItem(Player p, int type)
	{
		int n = 0;
		for (int i = 0; i < 50; i++) if (p.inventory[i] != null && !p.inventory[i].IsAir && p.inventory[i].type == type) n += p.inventory[i].stack;
		return n;
	}

	void DoSelect(Cmd c)
	{
		var p = Main.LocalPlayer;
		int id;
		if (!ItemID.Search.TryGetId(c.item, out id) || id <= 0) { Finish("bad item"); return; }
		for (int i = 0; i < 10; i++) {
			var it = p.inventory[i];
			if (it != null && !it.IsAir && it.type == id) {
				SelectSlot(p, i);
				Finish("selected " + c.item + " (slot " + (i + 1) + ")");
				return;
			}
		}
		for (int i = 10; i < 50; i++) {
			var it = p.inventory[i];
			if (it != null && !it.IsAir && it.type == id) {
				Finish(c.item + " is in backpack, not hotbar — move it to hotbar 1-0 first");
				return;
			}
		}
		Finish("not found " + c.item);
	}

	static void SelectSlot(Player p, int slot)
	{
		if (slot < 0 || slot > 9) return;
		// 泰拉瑞亚 1.4.5 起 selectedItem 只读：走游戏自己的热键栏选择状态（本地玩家下个 update 生效）
		p.selectedItemState.Select(slot);
	}

	void DoBuff(Cmd c)
	{
		var p = Main.LocalPlayer;
		int id;
		if (!ItemID.Search.TryGetId(c.item, out id) || id <= 0) { Finish("bad item"); return; }
		if (CountItem(p, id) <= 0) { Finish("no " + c.item); return; }
		var proto = new Item();
		proto.SetDefaults(id);
		if (proto.buffType <= 0) { Finish("not a buff item"); return; }
		p.ConsumeItem(id);
		p.AddBuff(proto.buffType, proto.buffTime > 0 ? proto.buffTime : 3600);
		Finish("buffed " + c.item);
	}

	void DoCraft(Cmd c)
	{
		var p = Main.LocalPlayer;
		int id;
		if (!ItemID.Search.TryGetId(c.item, out id) || id <= 0) { Finish("bad item"); return; }
		Recipe best = null;
		foreach (var r in Main.recipe) {
			if (r == null || r.createItem == null || r.createItem.type != id) continue;
			if (!CanCraft(p, r)) continue;
			best = r;
			break;
		}
		if (best == null) { Finish("no recipe for " + c.item); return; }
		int times = Math.Max(1, c.count > 0 ? c.count : 1);
		for (int k = 0; k < times; k++) {
			if (!CanCraft(p, best)) break;
			foreach (var req in best.requiredItem) if (req != null && req.stack > 0 && req.type > 0) for (int i = 0; i < req.stack; i++) p.ConsumeItem(req.type);
			int stack = best.createItem.stack;
			GiveItem(p, id, stack);
		}
		Finish("crafted " + c.item);
	}

	static bool StationNear(Player p, int tileType)
	{
		// 用游戏自己维护的「玩家附近合成站」表（工作台/熔炉/铁砧…的判定与 UI 一致）
		return tileType > 0 && p.adjTile != null && tileType < p.adjTile.Length && p.adjTile[tileType];
	}

	static bool CanCraft(Player p, Recipe r)
	{
		foreach (var req in r.requiredItem) {
			if (req == null || req.type <= 0 || req.stack <= 0) continue;
			if (CountItem(p, req.type) < req.stack) return false;
		}
		if (r.requiredTile > 0 && !StationNear(p, r.requiredTile)) return false;
		return true;
	}

	static bool GiveItem(Player p, int type, int stack)
	{
		for (int i = 0; i < 50; i++) {
			var it = p.inventory[i];
			if (it != null && !it.IsAir && it.type == type && it.stack < it.maxStack) {
				int add = Math.Min(stack, it.maxStack - it.stack);
				it.stack += add; stack -= add;
				if (stack <= 0) return true;
			}
		}
		for (int i = 0; i < 50; i++) {
			var it = p.inventory[i];
			if (it == null || it.IsAir) {
				p.inventory[i].SetDefaults(type);
				p.inventory[i].stack = stack;
				return true;
			}
		}
		return false;
	}

	void DoDigDown(Cmd c)
	{
		var p = Main.LocalPlayer;
		int fx = (int)(p.Center.X / 16f);
		int feet = (int)((p.position.Y + p.height + 1f) / 16f);
		int ty = -1;
		for (int k = 0; k <= 2 && ty < 0; k++) {
			int yy = feet + k;
			if (!WorldGen.InWorld(fx, yy, 10)) break;
			if (Main.tile[fx, yy].HasTile && (yy * 16 + 8) > p.Center.Y) ty = yy;
		}
		if (ty < 0) { Finish("no floor"); return; }
		for (int dy = 0; dy <= 2; dy++) {
			if (!WorldGen.InWorld(fx, ty + dy, 10)) break;
			Tile t = Main.tile[fx, ty + dy];
			if (t.LiquidAmount > 0 && t.LiquidType == 1) { Finish("lava below"); return; }
		}
		if (_cd > 0) { _cd--; return; }
		_cd = 6;
		for (int dx = -1; dx <= 0; dx++) {
			int tx = fx + dx;
			if (!WorldGen.InWorld(tx, ty, 10)) continue;
			if (Main.tile[tx, ty].HasTile) WorldGen.KillTile(tx, ty, false, false, false);
		}
		if (Math.Abs(p.velocity.Y) < 0.05f) {
			bool airBelow = true;
			for (int k = 1; k <= 2; k++) {
				if (!WorldGen.InWorld(fx, ty + k, 10)) break;
				if (Main.tile[fx, ty + k].HasTile) { airBelow = false; break; }
			}
			if (airBelow) p.velocity.Y = 1.5f;
		}
		if (_cyc > Math.Max(60, c.n > 0 ? c.n * 20 : 400)) Finish("digdown done");
	}

	void DoScoop(Cmd c)
	{
		int x0 = Math.Min(c.x, c.dx), x1 = Math.Max(c.x, c.dx);
		int y0 = Math.Min(c.y, c.dy), y1 = Math.Max(c.y, c.dy);
		int killed = 0;
		for (int x = x0; x <= x1; x++) {
			for (int y = y0; y <= y1; y++) {
				if (!WorldGen.InWorld(x, y, 10)) continue;
				if (!_dev && Main.Map[x, y].Light <= 0.01f) continue;
				Tile t = Main.tile[x, y];
				if (!t.HasTile) continue;
				int tt = t.TileType;
				if (tt == TileID.Containers || tt == TileID.Containers2 || tt == TileID.DemonAltar || tt == TileID.Heart) continue;
				bool lavaNear = false;
				for (int ax = x - 1; ax <= x + 1 && !lavaNear; ax++) {
					for (int ay = y - 1; ay <= y + 1 && !lavaNear; ay++) {
						if (!WorldGen.InWorld(ax, ay, 10)) continue;
						Tile nt = Main.tile[ax, ay];
						if (nt.LiquidAmount > 0 && nt.LiquidType == 1) lavaNear = true;
					}
				}
				if (lavaNear) continue;
				WorldGen.KillTile(x, y, false, false, false);
				killed++;
			}
		}
		Finish("scoop " + killed);
	}

	void DoTp(Cmd c)
	{
		var p = Main.LocalPlayer;
		int tx = c.x, ty = c.y;
		if (!WorldGen.InWorld(tx, ty, 10)) { Finish("oob"); return; }
		if (Main.tile[tx, ty].HasTile) { Finish("solid"); return; }
		p.position = new Vector2(tx * 16f + 8f - p.width / 2f, ty * 16f + 16f - p.height);
		p.velocity = Vector2.Zero;
		p.fallStart = (int)(p.position.Y / 16f);
		Finish("tp");
	}

	void DoUse(Cmd c)
	{
		var p = Main.LocalPlayer;
		string nm = c.item ?? "";
		int want = c.count > 0 ? c.count : 1;
		if (string.IsNullOrEmpty(nm)) { Finish("no item"); return; }
		if (!_dev) { UseItemInput(nm, want); return; }
		int used = 0;
		for (int i = 0; i < 50 && used < want; i++) {
			var it = p.inventory[i];
			if (it == null || it.IsAir) continue;
			if (!string.Equals(ItemName(it.type), nm, StringComparison.OrdinalIgnoreCase)) continue;
			while (it.stack > 0 && used < want) {
				if (it.mountType >= 0) { p.mount.SetMount(it.mountType, p); Finish("mounted " + it.Name); return; }
				if (it.type == ItemID.LifeCrystal) { p.statLifeMax += 20; p.statLifeMax2 += 20; p.statLife += 20; }
				else if (it.type == ItemID.ManaCrystal) { p.statManaMax += 20; p.statManaMax2 += 20; p.statMana += 20; }
				else if (it.type == ItemID.LifeFruit) { p.statLifeMax += 5; p.statLifeMax2 += 5; p.statLife += 5; }
				else if (it.healLife > 0) { p.statLife = Math.Min(p.statLifeMax2, p.statLife + it.healLife); }
				else if (it.healMana > 0) { p.statMana = Math.Min(p.statManaMax2, p.statMana + it.healMana); }
				p.ConsumeItem(it.type);
				used++;
			}
		}
		Finish("used " + nm + " x" + used);
	}

	void SwapArmor(Player p, int inv, int slot)
	{
		var tmp = p.armor[slot];
		p.armor[slot] = p.inventory[inv];
		p.inventory[inv] = tmp;
	}

	void DoEquip(Cmd c)
	{
		var p = Main.LocalPlayer;
		for (int i = 0; i < 50; i++) {
			var it = p.inventory[i];
			if (it == null || it.IsAir) continue;
			if (it.headSlot >= 0) SwapArmor(p, i, 0);
			else if (it.bodySlot >= 0) SwapArmor(p, i, 1);
			else if (it.legSlot >= 0) SwapArmor(p, i, 2);
			else if (it.accessory) {
				for (int s = 3; s < 10 && s < p.armor.Length; s++) {
					if (p.armor[s] == null || p.armor[s].IsAir) { SwapArmor(p, i, s); break; }
				}
			}
		}
		Finish("equipped def=" + p.statDefense);
	}

	void DoBridge(Cmd c)
	{
		var p = Main.LocalPlayer;
		int x0 = Math.Min(c.x, c.dx), x1 = Math.Max(c.x, c.dx);
		int y = c.y;
		int type = -1;
		for (int i = 0; i < 50; i++) {
			var it = p.inventory[i];
			if (it == null || it.IsAir || it.createTile < 0) continue;
			if (string.Equals(ItemName(it.type), c.item ?? "", StringComparison.OrdinalIgnoreCase)) { type = it.createTile; break; }
		}
		if (type < 0) { Finish("no block " + c.item); return; }
		int cap = c.count > 0 ? c.count : 300;
		int placed = 0;
		for (int x = x0; x <= x1 && placed < cap; x++) {
			if (!WorldGen.InWorld(x, y, 10)) continue;
			if (Main.tile[x, y].HasTile) continue;
			if (WorldGen.PlaceTile(x, y, type, false, true)) placed++;
		}
		Finish("bridge " + placed);
	}

	void DoProbe(Cmd c)
	{
		var p = Main.LocalPlayer;
		var sb = new StringBuilder(4096);
		sb.Append("{\"fx\":").Append((int)(p.Center.X / 16f));
		sb.Append(",\"feetPx\":").Append(F(p.position.Y + p.height));
		sb.Append(",\"feetTile\":").Append((int)((p.position.Y + p.height) / 16f));
		sb.Append(",\"vy\":").Append(F(p.velocity.Y));
		sb.Append(",\"tiles\":[");
		bool first = true;
		for (int dy = -2; dy <= 8; dy++) {
			for (int dx = -3; dx <= 3; dx++) {
				int tx = (int)(p.Center.X / 16f) + dx, ty = (int)((p.position.Y + p.height) / 16f) + dy;
				if (!WorldGen.InWorld(tx, ty, 10)) continue;
				Tile t = Main.tile[tx, ty];
				if (!first) sb.Append(',');
				first = false;
				sb.Append('[').Append(dx).Append(',').Append(dy).Append(',').Append(t.HasTile ? t.TileType : -1).Append(',')
				  .Append(t.HasTile ? "1" : "0").Append(",\"").Append(t.HasTile ? TileName(t.TileType) : "").Append("\"]");
			}
		}
		sb.Append("]}");
		EnsureDir();
		Wr("probe.json", sb.ToString());
		Finish("probed");
	}

	void DoItemInfo(Cmd c)
	{
		var p = Main.LocalPlayer;
		var it = p.HeldItem;
		if (!string.IsNullOrEmpty(c.item)) {
			for (int i = 0; i < 50; i++) { var a = p.inventory[i]; if (a != null && !a.IsAir && a.Name.Equals(c.item, StringComparison.OrdinalIgnoreCase)) { it = a; break; } }
			if (it == null || it.IsAir) { Finish("no such item"); return; }
		}
		if (it == null || it.IsAir) { Finish("empty hand"); return; }
		string info = "{" + string.Join(",", new[] {
			"\"name\":\"" + it.Name + "\"",
			"\"dmg\":" + it.damage,
			"\"useTime\":" + it.useTime,
			"\"useAnim\":" + it.useAnimation,
			"\"pick\":" + it.pick,
			"\"axe\":" + it.axe,
			"\"hammer\":" + it.hammer,
			"\"kb\":" + it.knockBack,
			"\"crit\":" + it.crit,
			"\"shoot\":" + it.shoot,
			"\"ammo\":" + it.ammo,
			"\"stack\":" + it.stack,
			"\"rare\":" + it.rare,
			"\"auto\":" + (it.autoReuse ? 1 : 0)
		}) + "}";
		Finish(info);
	}

	void DoPickup(Cmd c)
	{
		var p = Main.LocalPlayer;
		int range = c.range > 0 ? c.range : 10;
		Terraria.WorldItem best = null; float bd = range * 16f;
		foreach (var w in Main.item) {
			if (!w.active || w.inner.IsAir) continue;
			float d = Vector2.Distance(w.Center, p.Center);
			if (d < bd) { bd = d; best = w; }
		}
		if (best != null) {
			float dx = best.Center.X - p.Center.X;
			float dy = best.Center.Y - p.Center.Y;
			if (Math.Abs(dx) > 10f) WalkX(Math.Sign(dx));
			else if (Math.Abs(p.velocity.X) > 0.1f) p.velocity.X *= 0.5f;
			if (dy < -20f && Math.Abs(p.velocity.Y) < 0.2f) { _holdKeys = new[] { "jump" }; _holdUntil = _t + 12; }
			if (bd <= 26f) { Finish("picked " + best.inner.Name + " x" + best.inner.stack); return; }
		}
		if (_cyc > Math.Max(30, (c.ms > 0 ? c.ms : 4000) / 15)) Finish("pickup done");
	}

	void DoNav(Cmd c)
	{
		if (!_dev) { Finish("dev only"); return; }
		var p = Main.LocalPlayer;
		int feetX = (int)(p.Center.X / 16f);
		int feetY = (int)((p.position.Y + p.height - 2f) / 16f);
		if (_path == null) {
			int tx = c.x, ty = c.y;
			for (int ddy = 0; ddy < 4 && !BodyFree(tx, ty); ddy++) { if (BodyFree(tx, ty)) break; ty = c.y + ddy; }
			Bridge.Visible = _dev ? null : (x, y) => Main.Map[x, y].Light > 0.01f;
			_path = FindPath(feetX, feetY, tx, ty, 20000);
			_pi = 0; _stuckT = 0; _jumpTries = 0;
			if (_path == null) { Finish("no path"); return; }
			if (_path.Count == 0) { Finish("nav done"); _path = null; return; }
		}
		if (_pi >= _path.Count) { Finish("nav done"); _path = null; return; }
		var n = _path[_pi];
		float dx = (n.X * 16 + 8) - p.Center.X;
		float dy = (n.Y * 16 + 16) - (p.position.Y + p.height);
		if (Math.Abs(dx) < 10f && Math.Abs(dy) < 24f) { _pi++; _stuckT = 0; return; }
		int dir = dx > 0 ? 1 : -1;
		p.velocity.X = dir * 4.3f;
		if (dy < -12f && Math.Abs(p.velocity.Y) < 0.05f) { _holdKeys = new[] { "jump" }; _holdUntil = _t + 10; }
		if (dy > 24f && Math.Abs(p.velocity.Y) < 0.05f && Math.Abs(dx) < 12f) p.velocity.Y = 1.2f;
		if (Math.Abs(dx) < 3f) _stuckT++;
		else _stuckT = 0;
		if (_stuckT > 12) {
			_stuckT = 0;
			_jumpTries++;
			p.velocity.Y = -8.6f;
			if (_jumpTries > 6) { Finish("stuck"); _path = null; return; }
		}
		if (_cyc > 3600) { Finish("nav timeout"); _path = null; }
	}

	void DoGoto(Cmd c)
	{
		var p = Main.LocalPlayer;
		float dx = c.x * 16f + 8f - p.Center.X;
		if (Math.Abs(dx) < 16f) { Finish("at"); return; }
		WalkX(Math.Sign(dx));
		if (_cyc > Math.Max(30, (c.ms > 0 ? c.ms : 6000) / 15)) Finish("goto timeout");
	}

	bool TryHeal(Player p)
	{
		for (int i = 0; i < 50; i++) {
			var it = p.inventory[i];
			if (it == null || it.IsAir) continue;
			if (it.healLife <= 0) continue;
			if (!_dev) {
				// 交给游戏原生快捷治疗（H 键 / QuickHeal）：游戏自己挑血瓶、算药水 CD
				_holdKeys = new[] { "quickheal" };
				_holdUntil = _t + 4;
				return true;
			}
			p.statLife = Math.Min(p.statLifeMax2, p.statLife + it.healLife);
			p.ConsumeItem(it.type);
			return true;
		}
		return false;
	}

	void DoHeal(Cmd c)
	{
		var p = Main.LocalPlayer;
		int thr = c.count > 0 ? c.count : 60;
		if (p.statLife * 100 >= p.statLifeMax2 * thr) { Finish("hp ok"); return; }
		if (!_dev) {
			_holdKeys = new[] { "quickheal" };
			_holdUntil = _t + 4;
			Finish("quickheal");
			return;
		}
		for (int i = 0; i < 50; i++) {
			var it = p.inventory[i];
			if (it == null || it.IsAir) continue;
			if (it.healLife <= 0) continue;
			p.statLife = Math.Min(p.statLifeMax2, p.statLife + it.healLife);
			p.ConsumeItem(it.type);
			Finish("healed " + ItemName(it.type));
			return;
		}
		Finish("no potion");
	}

	// ---------- observation ----------
	static string ItemName(int type)
	{
		try {
			string n = ItemID.Search.GetName(type);
			if (!string.IsNullOrEmpty(n)) return n;
		}
		catch { }
		var it = new Item();
		it.SetDefaults(type);
		return it.Name;
	}

	static string TileName(int type)
	{
		try { return TileID.Search.GetName(type); } catch { return type.ToString(); }
	}

	void DoScan(Cmd c)
	{
		var p = Main.LocalPlayer;
		int r = c.range > 0 ? c.range : 60;
		int cx = (int)(p.Center.X / 16f), cy = (int)(p.Center.Y / 16f);
		var counts = new Dictionary<string, int>();
		var ores = new List<string>();
		var chests = new List<string>();
		var crystals = new List<string>();
		var altars = new List<string>();
		for (int dx = -r; dx <= r; dx++) {
			for (int dy = -r; dy <= r; dy++) {
				int x = cx + dx, y = cy + dy;
				if (!WorldGen.InWorld(x, y, 10)) continue;
				if (!_dev && Main.Map[x, y].Light <= 0.01f) continue;
				Tile t = Main.tile[x, y];
				if (!t.HasTile) continue;
				int tt = t.TileType;
				string nm = TileName(tt);
				if (nm.EndsWith("Ore", StringComparison.Ordinal) || nm == "Hellstone" || nm == "Obsidian") {
					counts.TryGetValue(nm, out int cur); counts[nm] = cur + 1;
					if (ores.Count < 80) ores.Add(nm + "|" + x + "|" + y);
				}
				if (tt == TileID.Containers || tt == TileID.Containers2) { if (chests.Count < 20) chests.Add(x + "|" + y); }
				if (tt == TileID.Heart) { if (crystals.Count < 20) crystals.Add(x + "|" + y); }
				if (tt == TileID.DemonAltar) { if (altars.Count < 10) altars.Add(x + "|" + y); }
			}
		}
		var sb = new StringBuilder(4096);
		sb.Append("{\"cx\":").Append(cx).Append(",\"cy\":").Append(cy).Append(",\"r\":").Append(r);
		sb.Append(",\"ores\":{");
		bool first = true;
		foreach (var kv in counts.OrderByDescending(k => k.Value)) {
			if (!first) sb.Append(',');
			first = false;
			sb.Append(J(kv.Key)).Append(':').Append(kv.Value);
		}
		sb.Append("},\"oreTiles\":[");
		for (int i = 0; i < ores.Count; i++) { if (i > 0) sb.Append(','); sb.Append(J(ores[i])); }
		sb.Append("],\"chests\":[");
		for (int i = 0; i < chests.Count; i++) { if (i > 0) sb.Append(','); sb.Append(J(chests[i])); }
		sb.Append("],\"crystals\":["); for (int i = 0; i < crystals.Count; i++) { if (i > 0) sb.Append(','); sb.Append(J(crystals[i])); }
		sb.Append("],\"altars\":["); for (int i = 0; i < altars.Count; i++) { if (i > 0) sb.Append(','); sb.Append(J(altars[i])); }
		sb.Append("]}");
		EnsureDir();
		Wr("scan.json", sb.ToString());
		Finish("scanned");
	}

	void DoFind(Cmd c)
	{
		var p = Main.LocalPlayer;
		string want = (c.item ?? "").Trim();
		if (want.Length == 0) { Finish("bad param: find needs name"); return; }
		int r = c.range > 0 ? c.range : 120;
		string note = "";
		if (!_dev && r > 40) { r = 40; note = "range clamped 40"; }
		int cx = (int)(p.Center.X / 16f), cy = (int)(p.Center.Y / 16f);
		var hits = new List<string>();
		var tally = new Dictionary<string, int>(StringComparer.Ordinal);
		int count = 0, seen = 0, vis = 0;
		for (int dx = -r; dx <= r; dx += 1) {
			for (int dy = -r; dy <= r; dy += 1) {
				int x = cx + dx, y = cy + dy;
				if (!WorldGen.InWorld(x, y, 10)) continue;
				Tile t = Main.tile[x, y];
				if (t.HasTile) seen++;
				if (!_dev) { int px = x * 16, py = y * 16; bool onScreen = px >= (int)Main.screenPosition.X - 160 && px <= (int)Main.screenPosition.X + Main.screenWidth + 160 && py >= (int)Main.screenPosition.Y - 160 && py <= (int)Main.screenPosition.Y + Main.screenHeight + 160; if (!onScreen && Main.Map[x, y].Light <= 0.01f) continue; }
				if (!t.HasTile) continue;
				vis++;
				string nm = TileName(t.TileType);
				tally.TryGetValue(nm, out int tq); tally[nm] = tq + 1;
				if (nm.IndexOf(want, StringComparison.OrdinalIgnoreCase) < 0) continue;
				count++;
				if (hits.Count < 60) hits.Add(nm + "|" + x + "|" + y);
			}
		}
		var sb = new StringBuilder(4096);
		sb.Append("{\"cx\":").Append(cx).Append(",\"cy\":").Append(cy).Append(",\"r\":").Append(r);
		sb.Append(",\"pattern\":").Append(J(want)).Append(",\"count\":").Append(count).Append(",\"hits\":[");
		for (int i = 0; i < hits.Count; i++) { if (i > 0) sb.Append(','); sb.Append(J(hits[i])); }
		sb.Append(']');
		if (count == 0) {
			sb.Append(",\"names\":[");
			int printed = 0;
			foreach (var kv in tally.OrderByDescending(q => q.Value).Take(8)) { if (printed++ > 0) sb.Append(','); sb.Append(J(kv.Key + "x" + kv.Value)); }
			sb.Append(']');
		}
		sb.Append('}');
		EnsureDir();
		Wr("find.json", sb.ToString());
		Finish("found " + count + " " + want + " (seen " + seen + ", vis " + vis + ")" + (note.Length > 0 ? "; " + note : ""));
	}

	void DoBuffSelf(Cmd c)
	{
		var p = Main.LocalPlayer;
		int id;
		if (!BuffID.Search.TryGetId(c.item, out id) || id <= 0) { Finish("bad buff " + c.item); return; }
		int secs = c.n > 0 ? c.n : 600;
		p.AddBuff(id, secs * 60);
		Finish("buffed " + c.item);
	}

	void DoChestItems(Cmd c)
	{
		string want = (c.item ?? "").Trim();
		var sb = new StringBuilder(8192);
		sb.Append("{\"pattern\":").Append(J(want)).Append(",\"chests\":[");
		int n = 0;
		if (Main.chest != null) {
			foreach (var ch in Main.chest) {
				if (ch == null) continue;
				var hits = new List<string>();
				for (int i = 0; i < ch.item.Length; i++) {
					var it = ch.item[i];
					if (it == null || it.IsAir || it.stack <= 0) continue;
					string nm = ItemName(it.type);
					if (want.Length > 0 && nm.IndexOf(want, StringComparison.OrdinalIgnoreCase) < 0) continue;
					hits.Add(nm + " x" + it.stack);
				}
				if (hits.Count == 0) continue;
				if (n > 0) sb.Append(',');
				n++;
				if (n > 200) break;
				sb.Append("{\"x\":").Append(ch.x).Append(",\"y\":").Append(ch.y).Append(",\"items\":[");
				for (int k = 0; k < hits.Count; k++) { if (k > 0) sb.Append(','); sb.Append(J(hits[k])); }
				sb.Append("]}");
			}
		}
		sb.Append("]}");
		EnsureDir();
		Wr("chestitems.json", sb.ToString());
		Finish("chestitems " + n);
	}

	void DoSpawn(Cmd c)
	{
		var p = Main.LocalPlayer;
		int id;
		if (!NPCID.Search.TryGetId(c.item, out id) || id <= 0) { Finish("bad npc"); return; }
		int n = NPC.NewNPC(p.GetSource_FromThis(), (int)p.Center.X + 24, (int)p.Center.Y, id);
		Finish(n > 0 ? ("spawned " + c.item + " #" + n) : "spawn failed");
	}

	void DoSmite(Cmd c)
	{
		int r = c.range > 0 ? c.range : 40;
		int dmg = c.count > 0 ? c.count : 100;
		int ms = c.ms > 0 ? c.ms : 5000;
		var p = Main.LocalPlayer;
		if (_cyc % 20 == 0) {
			foreach (var n in Main.npc) {
				if (!n.active || n.life <= 0 || n.friendly || n.townNPC || n.dontTakeDamage) continue;
				if (Vector2.Distance(n.Center, p.Center) > r * 16f) continue;
				try {
					n.SimpleStrikeNPC(dmg, n.Center.X > p.Center.X ? 1 : -1, false, 0f, DamageClass.Generic);
					_hits++;
				}
				catch (Exception e2) { Log("smite err " + e2.GetType().Name + ":" + e2.Message); }
			}
		}
		if (_cyc >= ms / 15) Finish("smited hits " + _hits);
	}

	void DoDrop(Cmd c)
	{
		var p = Main.LocalPlayer;
		string nm = (c.item ?? "").Trim();
		int want = c.count > 0 ? c.count : 1;
		int dropped = 0;
		for (int i = 0; i < 50 && dropped < want; i++) {
			var it = p.inventory[i];
			if (it == null || it.IsAir) continue;
			if (nm.Length > 0 && it.Name.IndexOf(nm, StringComparison.OrdinalIgnoreCase) < 0) continue;
			int type = it.type;
			int stack = Math.Min(it.stack, want - dropped);
			it.stack -= stack;
			if (it.stack <= 0) it.SetDefaults(0);
			try {
				int idx = Item.NewItem(p.GetSource_DropAsItem(), p.Center, type, stack);
				if (idx >= 0 && idx < Main.item.Length) Main.item[idx].velocity = new Vector2(p.direction * 2f, 2.5f);
			} catch { }
			dropped += stack;
		}
		Finish("dropped " + nm + " x" + dropped);
	}

	void DoSave(Cmd c)
	{
		try {
			if (Main.ActiveWorldFileData != null && Main.ActiveWorldFileData.IsCloudSave) {
				// WorldFile.SaveWorld on a cloud-save world moves the .wld into Worlds/Backups/*-cloud.zip
				// and then fails — the local world file would disappear. Refuse and tell the human to use
				// the in-game "Save & Exit" instead.
				Finish("rejected: cloud-save world — use in-game Save & Exit; agent save would move the .wld");
				return;
			}
			Terraria.IO.WorldFile.SaveWorld(false, false);
		} catch (Exception ex) { Finish("save world err " + ex.Message); return; }
		Finish("saved world local");
	}

	void DoRecipes(Cmd c)
	{
		string want = (c.item ?? "").Trim();
		var sb = new StringBuilder(8192);
		sb.Append("{\"pattern\":").Append(J(want)).Append(",\"list\":[");
		int n = 0;
		foreach (var r in Main.recipe) {
			if (r == null || r.createItem == null || r.createItem.type <= 0) continue;
			string nm = ItemName(r.createItem.type);
			if (want.Length > 0 && nm.IndexOf(want, StringComparison.OrdinalIgnoreCase) < 0) continue;
			if (n++ > 0) sb.Append(',');
			sb.Append("{\"name\":").Append(J(nm)).Append(",\"stack\":").Append(r.createItem.stack).Append(",\"need\":[");
			bool f = true;
			foreach (var req in r.requiredItem) {
				if (req == null || req.type <= 0 || req.stack <= 0) continue;
				if (!f) sb.Append(','); f = false;
				sb.Append("[").Append(J(ItemName(req.type))).Append(",").Append(req.stack).Append("]");
			}
			sb.Append("],\"stations\":[");
			f = true;
			foreach (var t in new int[] { r.requiredTile }) {
				if (t < 0) continue;
				if (!f) sb.Append(','); f = false;
				sb.Append(J(TileName(t)));
			}
			sb.Append("]}");
			if (n > 200) break;
		}
		sb.Append("]}");
		EnsureDir();
		Wr("recipes.json", sb.ToString());
		Finish("recipes " + n);
	}

	void DoLootNear(Cmd c)
	{
		var p = Main.LocalPlayer;
		int r = c.range > 0 ? c.range : 60;
		int cx = (int)(p.Center.X / 16f), cy = (int)(p.Center.Y / 16f);
		int looted = 0, chests = 0;
		var names = new List<string>();
		for (int i = 0; i < Main.chest.Length; i++) {
			var ch = Main.chest[i];
			if (ch == null) continue;
			if (Math.Abs(ch.x - cx) > r || Math.Abs(ch.y - cy) > r) continue;
			chests++;
			for (int k = 0; k < ch.item.Length; k++) {
				var it = ch.item[k];
				if (it == null || it.IsAir) continue;
				if (names.Count < 20) names.Add(ItemName(it.type) + "*" + it.stack);
				p.QuickSpawnItem(p.GetSource_Misc("loot"), it.type, it.stack);
				it.SetDefaults(0);
				looted++;
			}
			Chest.DestroyChest(ch.x, ch.y);
		}
		Finish("chests " + chests + " items " + looted + " [" + string.Join(",", names.ToArray()) + "]");
	}

	void WriteState()
	{
		var p = Main.LocalPlayer;
		var sb = new StringBuilder(4096);
		sb.Append("{\"tick\":").Append(_t);
		sb.Append(",\"status\":").Append(J(_status));
		sb.Append(",\"queue\":").Append(_q.Count);
		sb.Append(",\"mode\":\"").Append(ModeName).Append("\"");
		var hi = Main.LocalPlayer.HeldItem;
		sb.Append(",\"held\":{\"name\":").Append(J(hi != null ? hi.Name : ""))
			.Append(",\"dmg\":").Append(hi != null ? hi.damage : 0)
			.Append(",\"useTime\":").Append(hi != null ? hi.useTime : 0)
			.Append(",\"pick\":").Append(hi != null ? hi.pick : 0)
			.Append(",\"axe\":").Append(hi != null ? hi.axe : 0)
			.Append(",\"hammer\":").Append(hi != null ? hi.hammer : 0)
			.Append(",\"kinds\":").Append(ItemKindsJson(hi))
			.Append('}');
		sb.Append(",\"env\":").Append(EnvJson());
		sb.Append(",\"paused\":").Append(_paused ? "true" : "false");
		sb.Append(",\"pauseReason\":").Append(J(_pauseReason));
		sb.Append(",\"session\":").Append(J(_session));
		sb.Append(",\"failStreak\":").Append(_failStreak);
		sb.Append(",\"eventSeq\":").Append(_eventSeq).Append(",\"events\":[");
		for (int i = 0; i < _events.Count; i++) {
			if (i > 0) sb.Append(',');
			var e = _events[i];
			sb.Append("{\"seq\":").Append(e.seq).Append(",\"tick\":").Append(e.tick)
				.Append(",\"type\":").Append(J(e.type));
			if (!string.IsNullOrEmpty(e.data)) {
				string d = e.data;
				if (d.Length > 1 && d[0] == '{' && d[d.Length - 1] == '}') d = d.Substring(1, d.Length - 2);
				if (d.Length > 0) sb.Append(',').Append(d);
			}
			// data 是 "{...}" 片段：剥掉外层花括号后平铺进事件对象（与控制器期望的 {seq,tick,type,...} 一致）
			sb.Append('}');
		}
		sb.Append(']');
		sb.Append(",\"world\":{\"id\":").Append(J(WorldId()));
		sb.Append(",\"name\":").Append(J(Main.worldName));
		sb.Append(",\"day\":").Append(Main.dayTime ? "true" : "false");
		sb.Append(",\"time\":").Append((int)Main.time);
		sb.Append(",\"dayLength\":").Append(Main.dayLength);
		sb.Append(",\"nightLength\":").Append(Main.nightLength);
		sb.Append(",\"dayNum\":").Append(_dayNum);
		sb.Append(",\"difficulty\":").Append(J(DifficultyName()));
		sb.Append(",\"hardmode\":").Append(Main.hardMode ? "true" : "false");
		sb.Append(",\"blood\":").Append(Main.bloodMoon ? "true" : "false");
		sb.Append(",\"tiles\":[").Append(Main.maxTilesX).Append(',').Append(Main.maxTilesY).Append(']');
		sb.Append(",\"spawn\":[").Append(Main.spawnTileX).Append(',').Append(Main.spawnTileY).Append("]}");
		sb.Append(",\"p\":{\"x\":").Append(F(p.Center.X / 16f)).Append(",\"y\":").Append(F(p.Center.Y / 16f))
			.Append(",\"px\":").Append((int)p.Center.X).Append(",\"py\":").Append((int)p.Center.Y)
			.Append(",\"sx\":").Append((int)Main.screenPosition.X).Append(",\"sy\":").Append((int)Main.screenPosition.Y)
			.Append(",\"vw\":").Append(Main.screenWidth).Append(",\"vh\":").Append(Main.screenHeight)
			.Append(",\"zoom\":").Append(Main.GameViewMatrix.Zoom.X.ToString("0.00", Inv))
			.Append(",\"ui\":").Append(Main.UIScale.ToString("0.00", Inv))
			.Append(",\"mouse_tile\":[")
			.Append((int)((Main.mouseX + Main.screenPosition.X) / 16f)).Append(",").Append((int)((Main.mouseY + Main.screenPosition.Y) / 16f)).Append("]");
		sb.Append(",\"hp\":").Append(p.statLife).Append(",\"hpMax\":").Append(p.statLifeMax2);
		sb.Append(",\"mp\":").Append(p.statMana).Append(",\"mpMax\":").Append(p.statManaMax2);
		sb.Append(",\"dead\":").Append(p.dead ? "true" : "false");
		sb.Append(",\"sel\":").Append(p.selectedItem);
		// `held` above is the structured object (name/kinds/tool stats) consumed by
		// the bridge. Keep the legacy plain item label under a distinct key so it
		// cannot overwrite that object in the serialized JSON.
		sb.Append(",\"heldName\":").Append(J(p.HeldItem != null && !p.HeldItem.IsAir ? ItemName(p.HeldItem.type) : ""));
		sb.Append(",\"def\":").Append(p.statDefense);
		sb.Append(",\"buffs\":[");
		int bn = 0;
		for (int i = 0; i < p.buffType.Length; i++) {
			if (p.buffType[i] <= 0) continue;
			if (bn++ > 0) sb.Append(',');
			sb.Append(J(Lang.GetBuffName(p.buffType[i])));
		}
		sb.Append("]}");
		sb.Append(",\"inv\":[");
		int n = 0;
		for (int i = 0; i < 50; i++) {
			var it = p.inventory[i];
			if (it == null || it.IsAir || it.stack <= 0) continue;
			if (n++ > 0) sb.Append(',');
			sb.Append('[').Append(J(ItemName(it.type))).Append(',').Append(it.stack).Append(']');
		}
		sb.Append("],\"receipts\":[");
		n = 0;
		foreach (var rc in _receipts) {
			if (n++ > 0) sb.Append(',');
			sb.Append("{\"seq\":").Append(rc.seq).Append(",\"op\":").Append(J(rc.op)).Append(",\"status\":").Append(J(rc.status))
			  .Append(",\"reason\":").Append(J(rc.reason)).Append(",\"tick\":").Append(rc.tick)
			  .Append(",\"task_id\":").Append(J(rc.taskId))
			  .Append(",\"risk\":").Append(J(rc.risk))
			  .Append(",\"elapsedMs\":").Append(rc.elapsedMs).Append(",\"elapsedTicks\":").Append(rc.elapsedTicks)
			  .Append(",\"evidence\":").Append(string.IsNullOrEmpty(rc.evidence) ? "{}" : rc.evidence).Append('}');
		}
		sb.Append("],\"tasks\":[");
		n = 0;
		foreach (var tk in _tasks) {
			if (n++ > 0) sb.Append(',');
			sb.Append("{\"id\":").Append(J(tk.id)).Append(",\"title\":").Append(J(tk.title))
			  .Append(",\"state\":").Append(J(tk.state)).Append(",\"reason\":").Append(J(tk.reason))
			  .Append(",\"mode\":").Append(J(tk.mode)).Append(",\"seq\":").Append(tk.seq)
			  .Append(",\"total\":").Append(tk.total).Append(",\"completed\":").Append(tk.completed)
			  .Append(",\"ok\":").Append(tk.ok).Append(",\"failed\":").Append(tk.failed).Append(",\"stopped\":").Append(tk.stopped)
			  .Append(",\"lastOp\":").Append(J(tk.lastOp)).Append(",\"lastResult\":").Append(J(tk.lastResult))
			  .Append(",\"lastReason\":").Append(J(tk.lastReason))
			  .Append(",\"startedTick\":").Append(tk.startedTick).Append(",\"endedTick\":").Append(tk.endedTick)
			  .Append(",\"wallMs\":").Append(tk.wallMs).Append('}');
		}
		long rem = _leaseActive ? Math.Max(0, _leaseUntilMs - Environment.TickCount64) : 0;
		sb.Append("],\"lease\":{\"required\":").Append(_leaseRequired ? "true" : "false")
		  .Append(",\"active\":").Append(_leaseActive ? "true" : "false")
		  .Append(",\"id\":").Append(J(_leaseId)).Append(",\"ttl_ms\":").Append(_leaseTtlMs)
		  .Append(",\"remaining_ms\":").Append(rem).Append('}');
		sb.Append(",\"npcs\":[");
		n = 0;
		foreach (var npc in Main.npc) {
			if (!npc.active || npc.life <= 0) continue;
			float d = Vector2.Distance(npc.Center, p.Center) / 16f;
			if (d > (_dev ? 100f : 55f)) continue;
			if (n++ > 0) sb.Append(',');
			sb.Append('[').Append(J(NPCID.Search.GetName(npc.type))).Append(',')
			  .Append(F(npc.Center.X / 16f)).Append(',').Append(F(npc.Center.Y / 16f)).Append(',')
			  .Append(npc.life).Append(',').Append(npc.lifeMax).Append(',')
			  .Append(npc.boss ? "true" : "false").Append(',').Append(npc.friendly ? "true" : "false").Append(']');
		}
		sb.Append("],\"items\":[");
		n = 0;
		foreach (var it in Main.item) {
			if (!it.active || it.stack <= 0) continue;
			float d = Vector2.Distance(it.Center, p.Center) / 16f;
			if (d > (_dev ? 60f : 55f)) continue;
			if (n++ > 0) sb.Append(',');
			sb.Append('[').Append(J(ItemName(it.type))).Append(',').Append(it.stack).Append(',')
			  .Append(F(it.Center.X / 16f)).Append(',').Append(F(it.Center.Y / 16f)).Append(']');
		}
		sb.Append("],\"log\":[");
		for (int i = 0; i < _log.Count; i++) { if (i > 0) sb.Append(','); sb.Append(J(_log[i])); }
		sb.Append("]}");
		try { Wr("state.json", sb.ToString()); }
		catch { }
	}

	static void EnsureDir()
	{
		try { if (!Directory.Exists(Dir)) Directory.CreateDirectory(Dir); }
		catch { }
	}

	static string F(float v) => v.ToString("0.0", Inv);

	static string J(string s)
	{
		if (s == null) return "\"\"";
		var sb = new StringBuilder(s.Length + 2);
		sb.Append('"');
		foreach (char ch in s) {
			if (ch == '"' || ch == '\\') sb.Append('\\').Append(ch);
			else if (ch == '\n') sb.Append("\\n");
			else if (ch == '\r') { }
			else if (ch == '\t') sb.Append(' ');
			else if (ch < ' ') sb.Append(' ');
			else sb.Append(ch);
		}
		sb.Append('"');
		return sb.ToString();
	}
}
