using System;
using System.Collections.Generic;
using Microsoft.Xna.Framework;
using Terraria;
using Terraria.ID;

namespace AgentBridge145
{
	public partial class Bridge
	{
		internal static bool IsSolid(int x, int y)
		{
			if (!WorldGen.InWorld(x, y, 2)) return true;
			Tile t = Main.tile[x, y];
			if (!t.HasTile) return false;
			int ty = t.TileType;
			if (ty <= 0) return false;
			if (ty == TileID.ClosedDoor) return true;
			if (!Main.tileSolid[ty]) return false;
			if (Main.tileSolidTop[ty]) return false;
			return true;
		}

		internal static Func<int, int, bool> Visible;

		internal static bool BodyFree(int x, int y)
		{
			if (Visible != null && !Visible(x, y)) return false;
			return !IsSolid(x, y) && !IsSolid(x, y - 1);
		}

		// A* on tile grid, returns list of (x,y) feet positions
		internal static List<Point> FindPath(int sx, int sy, int tx, int ty, int maxNodes)
		{
			var open = new List<Point>();
			var gScore = new Dictionary<long, int>();
			var came = new Dictionary<long, long>();
			Func<int, int, long> K = (x, y) => ((long)x << 32) ^ (uint)y;
			long start = K(sx, sy), goal = K(tx, ty);
			gScore[start] = 0;
			open.Add(new Point(sx, sy));
			int expanded = 0;
			while (open.Count > 0 && expanded < maxNodes)
			{
				int best = 0; int bestF = int.MaxValue;
				for (int i = 0; i < open.Count; i++)
				{
					Point p = open[i];
					long k = K(p.X, p.Y);
					int g = gScore[k];
					int h = Math.Abs(p.X - tx) + Math.Abs(p.Y - ty);
					if (g + h < bestF) { bestF = g + h; best = i; }
				}
				Point cur = open[best];
				open.RemoveAt(best);
				expanded++;
				long ck = K(cur.X, cur.Y);
				if (ck == goal)
				{
					var path = new List<Point>();
					long node = goal;
					while (came.ContainsKey(node))
					{
						path.Add(new Point((int)(node >> 32), (int)(node & 0xffffffff)));
						node = came[node];
					}
					path.Reverse();
					return path;
				}
				int cg = gScore[ck];
				int cx = cur.X, cy = cur.Y;
				// candidate moves: dir(-1/1), new feet y offsets
				for (int d = -1; d <= 1; d += 2)
				{
					for (int dy = -3; dy <= 0; dy++)
					{
						int nx = cx + d, ny = cy + dy;
						if (!WorldGen.InWorld(nx, ny, 2)) continue;
						if (!BodyFree(nx, ny)) continue;
						if (dy < 0 && !BodyFree(cx, cy + dy)) continue; // headroom to jump
						int cost = 1 + (dy < 0 ? -dy * 2 : 0);
						// require support somewhere below within 2 if not falling far
						long nk = K(nx, ny);
						int ng = cg + cost;
						if (gScore.TryGetValue(nk, out int old) && old <= ng) continue;
						gScore[nk] = ng;
						came[nk] = ck;
						open.Add(new Point(nx, ny));
					}
					// fall straight down
					for (int k = 1; k <= 12; k++)
					{
						int ny = cy + k;
						if (!BodyFree(cx + d, ny)) break;
						long nk = K(cx + d, ny);
						int ng = cg + k;
						if (gScore.TryGetValue(nk, out int old2) && old2 <= ng) continue;
						gScore[nk] = ng;
						came[nk] = ck;
						open.Add(new Point(cx + d, ny));
					}
				}
			}
			return null;
		}
	}
}
