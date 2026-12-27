#!/usr/bin/env python3
"""Offline tests for scripts/research.py — no network."""
import json
import os
import sys
import tempfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import research as rs  # noqa: E402
import advisor as adv  # noqa: E402

fails = 0


def check(name, fn):
    global fails
    try:
        fn()
        print("  PASS", name)
    except Exception as e:  # noqa: BLE001
        fails += 1
        print("  FAIL", name, "—", repr(e))


def t_rules():
    r = rs.live_rules({"overrides": {}})
    assert r["daytrade"]["min_gap"] == 0.02 and r["daytrade"]["flat_at"] == "15:50"
    assert r["aggressive"]["max_hold_days"] == 21 and r["aggressive"]["be_trigger"] == 0.10
    assert abs(sum(r["longterm"]["allocation"].values()) - 1.0) < 1e-9
    r2 = rs.live_rules({"overrides": {"daytrade": {"stop_pct": 0.025}, "longterm": {"drift": 9}}})
    assert r2["daytrade"]["stop_pct"] == 0.025
    assert r2["longterm"]["drift"] == 0.05, "the Nest Egg is never tuned"
    adv.STRATEGY_META["daytrade"]["stop_pct"] = 0.02       # undo for later tests


def t_exits():
    gro = [{"symbol": "UP", "r26": 12.0, "r52": 20.0, "pos": 0.80},
           {"symbol": "EDGE", "r26": 3.0, "r52": 9.0, "pos": 0.55},    # failed entry (0.65) but above exit (0.45)
           {"symbol": "BROKE", "r26": -2.0, "r52": 5.0, "pos": 0.6},
           {"symbol": "SLID", "r26": 1.0, "r52": 2.0, "pos": 0.30},
           {"symbol": "NODATA"}]
    agg = [{"symbol": "FADE", "r13": -1.0, "pos": 0.5}, {"symbol": "OK", "r13": 5.0, "pos": 0.6}]
    ex = rs.exit_flags(gro, agg)
    assert set(ex["growth"]) == {"BROKE", "SLID"}, ex
    assert "EDGE" not in ex["growth"], "hysteresis: not sold just for missing the entry bar"
    assert set(ex["aggressive"]) == {"FADE"}
    assert "trend broke" in ex["growth"]["BROKE"]


def t_tuning():
    meta = {"stop_pct": 0.08, "target_pct": 0.20}
    few = [{"pnl_pct": -8.0, "reason": "stop loss"}] * 10
    assert rs.daily_strategy_decision("aggressive", few, meta)[0] is None, "needs 30 trades"
    stopped = [{"pnl_pct": -8.0, "reason": "stop loss"}] * 20 + [{"pnl_pct": 5.0, "reason": "holding time up"}] * 10
    ch, why = rs.daily_strategy_decision("aggressive", stopped, meta)
    assert ch == {"stop_pct": 0.10}, (ch, why)
    slow = [{"pnl_pct": 4.0, "reason": "holding time up"}] * 20 + [{"pnl_pct": -3.0, "reason": "momentum faded"}] * 10
    ch, _ = rs.daily_strategy_decision("aggressive", slow, meta)
    assert ch == {"target_pct": 0.15}, ch
    top = {"stop_pct": 0.12, "target_pct": 0.15}
    assert rs.daily_strategy_decision("aggressive", stopped, top)[0] is None, "ladders have a ceiling"


def t_archive_and_tune_files():
    with tempfile.TemporaryDirectory() as d:
        rs.TRADES_PATH = os.path.join(d, "trades.json")
        rs.LIVE_PATH = os.path.join(d, "live.json")
        rs.REPORT_PATH = os.path.join(d, "REPORT.md")
        rs.README_PATH = os.path.join(d, "README.md")
        open(rs.README_PATH, "w").write("top\n<!-- ADVISOR:START -->\nold\n<!-- ADVISOR:END -->\nbottom\n")
        state = {"as_of_date": "2026-12-28", "inception_date": "2026-12-28",
                 "benchmark": {"total_return_pct": 0.5},
                 "strategies": {k: {"total_return_pct": 1.0, "vs_spy_pct": 0.5, "closed_trades": 1,
                                    "win_rate_pct": 100.0, "positions": [], "recent_trades": []}
                                for k in adv.STRATEGY_KEYS}}
        trades = {"daytrade": [{"id": "a", "symbol": "TSLA", "pnl_pct": 3.0, "exit_date": "2026-12-28", "reason": "x"}]}
        real = rs.fetch_json
        rs.fetch_json = lambda url, timeout=25: state if url.endswith("/state") else trades
        try:
            rs.run_archive()
            rs.run_archive()                               # idempotent: no duplicate trades
        finally:
            rs.fetch_json = real
        arch = json.load(open(rs.TRADES_PATH))
        assert len(arch["daytrade"]) == 1
        readme = open(rs.README_PATH).read()
        assert "top" in readme and "bottom" in readme and "old" not in readme and "Day Trader" in readme
        assert "Live since" in open(rs.REPORT_PATH).read()


for name, fn in [("live rules: defaults + adopted tuning, Nest Egg untouchable", t_rules),
                 ("exit flags: trend breaks sold, hysteresis keeps borderline names", t_exits),
                 ("self-tuning: evidence-gated, one notch, ladders capped", t_tuning),
                 ("archive: README section swapped, trades appended once", t_archive_and_tune_files)]:
    check(name, fn)

print()
if fails:
    print(f"{fails} RESEARCH FAILURES")
    sys.exit(1)
print("ALL RESEARCH TESTS PASSED")
