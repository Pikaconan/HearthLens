"""Synthetic regression tests for src-tauri/assets/hearthpilot_bridge.py.

Uses stub HearthPilot client modules in a temporary directory so the bridge can
be imported without a local HearthPilot installation or model weights.
Run with: python tests/hearthpilot_bridge.test.py
"""

import contextlib
import io
import queue
import shutil
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ASSETS = ROOT / "src-tauri" / "assets"

FAKE_MODULES = {
    "decision_client.py": """
import threading

class DecisionClient:
    instances = []
    start_gate = None
    started_event = None
    def __init__(self, profile, client_dir):
        self.profile = profile
        self.requests = []
        self.winrate_calls = 0
        DecisionClient.instances.append(self)
    def start(self):
        if DecisionClient.started_event is not None:
            DecisionClient.started_event.set()
        gate = DecisionClient.start_gate
        if gate is not None:
            gate.wait(3.0)
    def stop(self):
        pass
    def request(self, req):
        self.requests.append(req)
        return {
            "ok": True,
            "type": req.get("type", "advise"),
            "lethal": False,
            "line": [{"type": "END_TURN"}],
            "candidates": [],
            "warnings": [],
            "posterior": [],
            "winProb": 0.55,
            "elapsedMs": 10,
            "nodes": 1,
        }
    def predict_winrate(self, req):
        self.winrate_calls += 1
        return {"ok": True, "winProb": 0.55, "elapsedMs": 5}

def extract_winrate(resp):
    return {"source": "fake"}
""",
    "hs_config.py": """
def find_latest_power_log(logs_root):
    return None
def find_latest_session_dir(logs_root):
    return None
def find_logs_root(configured=None):
    return None
""",
    "menu_tracker.py": """
class MenuLogTracker:
    def __init__(self):
        self.scene = None
        self.prev_scene = None
    def poll(self, session):
        pass
    def mark_gameplay(self):
        self.prev_scene = self.scene
        self.scene = "GAMEPLAY"
""",
    "power_log_parser.py": """
class PowerLogTracker:
    main_turn_enabled = True
    def __init__(self, deck_name="", own_deck_cards=None, deck_code=""):
        self.deck_name = deck_name
        self.own_deck_cards = own_deck_cards or []
        self.deck_code = deck_code
        self.live_names = {}
        self.in_game = False
        self.block_depth = 0
        self.mulligan_offer = None
        self.pending_choice = None
        self.match_generation = 1
        self.feed_count = 0
    def reset(self):
        self.in_game = False
        self.block_depth = 0
    def set_deck(self, *args, **kwargs):
        pass
    def feed_line(self, line):
        self.feed_count += 1
        if "CREATE_GAME" in line:
            self.in_game = True
            return ("game_start", None)
        if "STATE=COMPLETE" in line or "tag=STATE value=COMPLETE" in line:
            self.in_game = False
            return ("game_over", None)
        return None
    def is_our_main_turn(self):
        return bool(self.main_turn_enabled)
    def state_signature(self):
        return "sig" if self.main_turn_enabled else None
    def advisor_request(self):
        return None
    def advisor_choice_id(self, req):
        return 0
    def build_advise_request(self):
        return {"type": "advise", "turn": 4, "ownHero": {"baseMana": 5, "tempMana": 0, "usedMana": 2}, "ownHand": []}
    def build_winrate_request(self):
        return {"type": "winrate"}
""",
    "profiles.py": """
DEFAULT_GLOBAL_CONFIG = {"deck_name": "FakeDeck"}

def _profile_from_entry(name, entry, cfg):
    if not isinstance(entry, dict):
        entry = {}
    return {
        "deck_name": entry.get("deck_name") or entry.get("name") or name or cfg.get("deck_name") or "FakeDeck",
        "deck_code": entry.get("deck_code", cfg.get("deck_code", "")),
        "own_deck_cards": entry.get("own_deck_cards", cfg.get("own_deck_cards", [])),
        "model": entry.get("model", cfg.get("model", "fake.pt")),
        "backend_command": entry.get("backend_command", cfg.get("backend_command", [])),
    }

def list_profiles(cfg):
    profiles = cfg.get("profiles")
    if isinstance(profiles, dict):
        return [str(k) for k in profiles.keys()]
    if isinstance(profiles, list):
        return [
            str(p.get("name"))
            for p in profiles
            if isinstance(p, dict) and p.get("name")
        ]
    return []

def resolve_profile_config(cfg, name=None):
    profiles = cfg.get("profiles")
    if isinstance(profiles, dict) and profiles:
        active = name or cfg.get("active_profile")
        if active not in profiles:
            active = next(iter(profiles))
        return (active, _profile_from_entry(active, profiles.get(active), cfg))
    if isinstance(profiles, list) and profiles:
        entries = [p for p in profiles if isinstance(p, dict)]
        if entries:
            active = name or cfg.get("active_profile")
            chosen = next(
                (p for p in entries if p.get("name") == active),
                entries[0],
            )
            label = chosen.get("name") or active or "profile"
            return (label, _profile_from_entry(label, chosen, cfg))
    profile = {
        "deck_name": cfg.get("deck_name") or "FakeDeck",
        "deck_code": cfg.get("deck_code", ""),
        "own_deck_cards": cfg.get("own_deck_cards", []),
        "model": cfg.get("model", "fake.pt"),
        "backend_command": cfg.get("backend_command", []),
    }
    return (name or profile["deck_name"], profile)
""",
}


class FakeDaemon:
    def __init__(self, response=None):
        self.requests = []
        self.winrate_calls = 0
        self.response = response

    def request(self, req):
        self.requests.append(req)
        if self.response is not None:
            return dict(self.response)
        return {
            "ok": True,
            "type": req.get("type", "advise"),
            "turn": 20,
            "lethal": True,
            "line": [{"type": "END_TURN"}],
            "candidates": [],
            "warnings": [],
            "elapsedMs": 12,
            "nodes": 1,
            "posterior": [],
            "winProb": 0.51,
        }

    def predict_winrate(self, req):
        self.winrate_calls += 1
        return {"ok": True, "winProb": 0.55}

    def start(self):
        pass

    def stop(self):
        pass


class StdinQueue:
    _SENTINEL = object()

    def __init__(self, initial_lines=None):
        self._q = queue.Queue()
        for line in initial_lines or []:
            self.push(line)

    def push(self, value):
        self._q.put(value)

    def close(self):
        self._q.put(self._SENTINEL)

    def __iter__(self):
        return self

    def __next__(self):
        item = self._q.get()
        if item is self._SENTINEL:
            raise StopIteration
        return item


class SilentStdout:
    def __init__(self):
        self.lines = []
        self._lock = threading.Lock()

    def write(self, data):
        with self._lock:
            self.lines.append(data)
        return len(data)

    def flush(self):
        pass


class BridgeTestBase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = Path(tempfile.mkdtemp(prefix="hearthlens-hp-bridge-test-"))
        client_dir = cls.tmp / "client"
        client_dir.mkdir(parents=True, exist_ok=True)
        for name, content in FAKE_MODULES.items():
            (client_dir / name).write_text(content, encoding="utf-8")
        cls.hp_root = cls.tmp / "hp_root"
        shutil.copytree(client_dir, cls.hp_root / "client")
        cls.sample_log = cls.tmp / "Power.log"
        cls.sample_log.write_text(
            "D 20:00:00.000 GameState.DebugPrintPower() - CREATE_GAME\n",
            encoding="utf-8",
        )
        assets_str = str(ASSETS)
        if assets_str not in sys.path:
            sys.path.insert(0, assets_str)
        import importlib

        for mod in [
            "hearthpilot_bridge",
            "decision_client",
            "hs_config",
            "menu_tracker",
            "power_log_parser",
            "profiles",
        ]:
            sys.modules.pop(mod, None)
        cls.hb = importlib.import_module("hearthpilot_bridge")

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        self._capture = contextlib.redirect_stdout(io.StringIO())
        self._capture.__enter__()
        self.addCleanup(self._capture.__exit__, None, None, None)

    def make_bridge(self):
        bridge = self.hb.HeadlessHearthPilotBridge(
            hp_root=self.hp_root,
            logs_root="",
            device="auto",
            initial_deck=None,
        )
        return bridge

    def make_root(self, tag):
        root = Path(tempfile.mkdtemp(prefix=f"hearthlens-hp-{tag}-", dir=self.tmp))
        shutil.copytree(self.hp_root / "client", root / "client")
        (root / "exp" / "v62").mkdir(parents=True, exist_ok=True)
        return root

    def make_bridge_at(self, root, device="auto"):
        return self.hb.HeadlessHearthPilotBridge(
            hp_root=root,
            logs_root="",
            device=device,
            initial_deck=None,
        )

    def write_file(self, root, rel, content=b"x"):
        path = root / rel
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(content)
        return path

    def _wait_until(self, predicate, timeout=3.0, message="condition timed out"):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.01)
        self.fail(message)

    def _start_real_run(self, bridge, stdin_queue, stdout_sink):
        old_stdin, old_stdout = sys.stdin, sys.stdout
        sys.stdin = stdin_queue
        sys.stdout = stdout_sink
        thread = threading.Thread(target=bridge.run, daemon=True)
        thread.start()

        def stop():
            stdin_queue.push('{"cmd":"shutdown"}\n')
            stdin_queue.close()
            thread.join(timeout=1.5)
            sys.stdin = old_stdin
            sys.stdout = old_stdout

        self.addCleanup(stop)
        return thread

    def _prepare_real_run(self, log_text):
        run_dir = Path(tempfile.mkdtemp(prefix="hearthlens-hp-run-"))
        self.addCleanup(shutil.rmtree, run_dir, True)
        session = run_dir / "session"
        session.mkdir()
        power_log = session / "Power.log"
        power_log.write_text(log_text, encoding="utf-8")

        gate = threading.Event()
        started = threading.Event()
        client_dir = str(self.hp_root / "client")
        if client_dir not in sys.path:
            sys.path.insert(0, client_dir)
        import decision_client as dc_module
        old_gate = dc_module.DecisionClient.start_gate
        old_started = dc_module.DecisionClient.started_event
        old_instances = list(dc_module.DecisionClient.instances)
        dc_module.DecisionClient.start_gate = gate
        dc_module.DecisionClient.started_event = started
        dc_module.DecisionClient.instances = []

        def restore_model():
            gate.set()
            dc_module.DecisionClient.start_gate = old_gate
            dc_module.DecisionClient.started_event = old_started
            dc_module.DecisionClient.instances = old_instances

        self.addCleanup(restore_model)
        return session, power_log, gate, started, dc_module.DecisionClient


class LiveOfflineIsolationTests(BridgeTestBase):
    def test_live_match_rejects_offline_replay_without_polluting_state(self):
        b = self.make_bridge()
        b.tracker.in_game = True
        b.state["inGame"] = True
        b.state["responseKind"] = "advise"
        b.state["advise"] = {
            "metaLine": "T4 live",
            "rerankerChanged": False,
            "nextStep": "T4 live step",
            "followUps": [],
            "candidates": [],
            "warnings": [],
        }
        b.state["lethalBanner"] = None
        b.req_seq = 5
        b.last_scheduled_sig = ("advise", 1, "LiveTurn4")

        b._replay_file(str(self.sample_log))

        self.assertIn("实战对局", b.state["footer"])
        self.assertTrue(b.state["inGame"])
        self.assertEqual(b.state["advise"]["nextStep"], "T4 live step")
        self.assertIsNone(b.state["lethalBanner"])
        self.assertEqual(b.req_seq, 5)
        self.assertEqual(b.last_scheduled_sig, ("advise", 1, "LiveTurn4"))
        self.assertIsNone(b.replay_pending_path)

    def test_game_start_cancels_queued_replay_and_discards_stale_replay_result(self):
        b = self.make_bridge()
        b.tracker.in_game = False
        b.state["inGame"] = False
        b.state["responseKind"] = "advise"
        b.state["advise"] = {"nextStep": "live", "followUps": [], "candidates": [], "warnings": []}
        b.replay_pending_path = str(self.sample_log)
        b.replay_active = True
        stale_seq = b.replay_seq
        b.tracker.feed_line = lambda line: ("game_start", None)

        b._feed_live_line("dummy")

        self.assertTrue(b.state["inGame"])
        self.assertIsNone(b.replay_pending_path)
        self.assertFalse(b.replay_active)
        self.assertNotEqual(b.replay_seq, stale_seq)
        self.assertIn("作废", b.state["footer"])
        self.assertIsNone(b.state["advise"])

        # A late in-flight replay result must be discarded."""
        daemon = FakeDaemon()
        req = {"type": "advise", "turn": 20, "ownHero": {"baseMana": 5, "tempMana": 0, "usedMana": 0}, "ownHand": []}
        b.tracker.in_game = True
        b._run_replay_request(req, stale_seq, daemon)
        self.assertEqual(daemon.requests, [], "stale replay must not even call daemon")
        self.assertTrue(b.state["inGame"])
        self.assertIsNone(b.state["advise"])
        self.assertIsNone(b.state["lethalBanner"])

    def test_warmup_queued_replay_survives_live_game_over_and_runs_when_ready(self):
        b = self.make_bridge()
        b.model_ready = False
        b.daemon = None
        b.boot_error = None
        b.tracker.in_game = False
        b.state["inGame"] = False

        b._replay_file(str(self.sample_log))
        self.assertEqual(b.replay_pending_path, str(self.sample_log))
        self.assertIn("预热", b.state["footer"])

        # Live game_over arrives while the model is still booting.
        b.tracker.in_game = True
        b.tracker.feed_line = lambda line: ("game_over", None)
        b._feed_live_line("dummy")
        self.assertFalse(b.state["inGame"])
        self.assertEqual(b.replay_pending_path, str(self.sample_log))
        self.assertIn("离线回放", b.state["footer"])

        # Model finishes booting: the queued replay must be launched, not swallowed.
        replayed = []
        b._replay_file = lambda path: replayed.append(path)
        b._DecisionClient = lambda profile, client_dir: FakeDaemon()
        b._boot_model(b.boot_gen, b.effective_profile)
        self.assertTrue(b.model_ready)
        self.assertEqual(replayed, [str(self.sample_log)])
        self.assertIsNone(b.replay_pending_path)

    def test_idle_replay_uses_its_own_sequence_and_keeps_in_game_false(self):
        b = self.make_bridge()
        b.tracker.in_game = False
        b.state["inGame"] = False
        b.req_seq = 9
        b.replay_seq = 0
        b.model_ready = True
        daemon = FakeDaemon()
        req = {"type": "advise", "turn": 20, "ownHero": {"baseMana": 5, "tempMana": 0, "usedMana": 0}, "ownHand": []}

        b._run_replay_request(req, 0, daemon)

        self.assertEqual(len(daemon.requests), 1)
        self.assertEqual(b.req_seq, 9, "replay must not advance the live request sequence")
        self.assertFalse(b.state["inGame"], "replay must never flip live inGame")
        self.assertEqual(b.state["responseKind"], "advise")
        self.assertIn("T20", b.state["advise"]["metaLine"])


class RealRunHistoryCatchupTests(BridgeTestBase):
    def _configure_bridge(self, session, power_log, allow_read):
        b = self.make_bridge()
        b._find_logs_root = lambda configured=None: (
            allow_read.wait(3.0),
            str(session),
        )[1]
        b._find_latest_session_dir = lambda root: session
        b._find_latest_power_log = lambda root: power_log
        return b

    def test_cold_start_completed_history_does_not_swallow_queued_replay(self):
        history = (
            "D 20:00:00.000 GameState.DebugPrintPower() - CREATE_GAME\n"
            "D 20:01:00.000 GameState.DebugPrintPower() - TAG_CHANGE Entity=1 tag=STATE value=COMPLETE\n"
        )
        session, power_log, model_gate, started, DecisionClient = self._prepare_real_run(history)
        allow_read = threading.Event()
        b = self._configure_bridge(session, power_log, allow_read)
        stdin_q = StdinQueue(['{"cmd":"replay_file","path":%s}\n' % __import__("json").dumps(str(self.sample_log))])
        sink = SilentStdout()
        self._start_real_run(b, stdin_q, sink)

        # Replay is queued while the model is still booting and before history is read.
        self._wait_until(
            lambda: b.replay_pending_path == str(self.sample_log),
            message="replay should be queued before history catch-up",
        )
        allow_read.set()
        self._wait_until(
            lambda: b.tracker.feed_count >= 2 and not b.history_catchup,
            message="history catch-up should reach EOF",
        )
        self.assertFalse(b.state["inGame"])
        self.assertEqual(
            b.replay_pending_path,
            str(self.sample_log),
            "historical game_start must not clear the queued replay",
        )
        self.assertIn("历史日志已追平", b.state["footer"])
        self.assertEqual(DecisionClient.instances[-1].requests, [])

        # Model becomes ready after history catch-up: queued replay must auto-execute.
        model_gate.set()
        self._wait_until(
            lambda: b.model_ready and b.state.get("responseKind") == "advise",
            message="queued replay should auto-run after model becomes ready",
        )
        self.assertIsNone(b.replay_pending_path)
        self.assertFalse(b.state["inGame"])
        self.assertGreaterEqual(len(DecisionClient.instances[-1].requests), 1)
        self.assertIn("评估完成", b.state["footer"])

    def test_catchup_ending_in_live_game_cancels_queued_replay_with_feedback(self):
        history = "D 20:00:00.000 GameState.DebugPrintPower() - CREATE_GAME\n"
        session, power_log, model_gate, started, DecisionClient = self._prepare_real_run(history)
        allow_read = threading.Event()
        b = self._configure_bridge(session, power_log, allow_read)
        # Prevent unrelated live advice scheduling in this test.
        b.tracker.is_our_main_turn = lambda: False
        stdin_q = StdinQueue(['{"cmd":"replay_file","path":%s}\n' % __import__("json").dumps(str(self.sample_log))])
        sink = SilentStdout()
        self._start_real_run(b, stdin_q, sink)

        self._wait_until(lambda: b.replay_pending_path == str(self.sample_log))
        allow_read.set()
        self._wait_until(lambda: b.tracker.feed_count >= 1 and not b.history_catchup)
        self.assertEqual(b.replay_pending_path, None)
        self.assertTrue(b.state["inGame"])
        self.assertIn("取消", b.state["footer"])
        self.assertIn("离线回放", b.state["footer"])

        # Releasing the model afterwards must not run the cancelled replay.
        model_gate.set()
        self._wait_until(lambda: b.model_ready)
        time.sleep(0.15)
        self.assertEqual(DecisionClient.instances[-1].requests, [])
        self.assertEqual(b.state.get("responseKind"), "none")

    def test_live_game_start_after_catchup_cancels_queued_replay(self):
        history = (
            "D 20:00:00.000 GameState.DebugPrintPower() - CREATE_GAME\n"
            "D 20:01:00.000 GameState.DebugPrintPower() - TAG_CHANGE Entity=1 tag=STATE value=COMPLETE\n"
        )
        session, power_log, model_gate, started, DecisionClient = self._prepare_real_run(history)
        allow_read = threading.Event()
        b = self._configure_bridge(session, power_log, allow_read)
        stdin_q = StdinQueue(['{"cmd":"replay_file","path":%s}\n' % __import__("json").dumps(str(self.sample_log))])
        sink = SilentStdout()
        self._start_real_run(b, stdin_q, sink)

        self._wait_until(lambda: b.replay_pending_path == str(self.sample_log))
        allow_read.set()
        self._wait_until(lambda: b.tracker.feed_count >= 2 and not b.history_catchup)
        self.assertEqual(b.replay_pending_path, str(self.sample_log))

        # A genuinely new live game arrives after catch-up: cancel with feedback.
        with power_log.open("a", encoding="utf-8") as fh:
            fh.write("D 21:00:00.000 GameState.DebugPrintPower() - CREATE_GAME\n")
            fh.flush()
        self._wait_until(
            lambda: b.replay_pending_path is None and "作废" in b.state["footer"],
            message="post-catchup live game_start should cancel queued replay",
        )
        self.assertTrue(b.state["inGame"])
        self.assertIn("离线回放", b.state["footer"])


class RealRunHistoryCatchupEdgeTests(BridgeTestBase):
    def _configure_bridge(self, session, power_log, allow_read):
        b = self.make_bridge()
        b._find_logs_root = lambda configured=None: (
            allow_read.wait(3.0),
            str(session),
        )[1]
        b._find_latest_session_dir = lambda root: session
        b._find_latest_power_log = lambda root: power_log
        return b

    def test_model_ready_mid_catchup_does_not_cancel_queued_replay(self):
        history = (
            "D 20:00:00.000 GameState.DebugPrintPower() - CREATE_GAME\n"
            "D 20:01:00.000 GameState.DebugPrintPower() - TAG_CHANGE Entity=1 tag=STATE value=COMPLETE\n"
        )
        session, power_log, model_gate, started, DecisionClient = self._prepare_real_run(history)
        allow_read = threading.Event()
        seen_game_start = threading.Event()
        allow_complete = threading.Event()
        self.addCleanup(allow_complete.set)
        b = self._configure_bridge(session, power_log, allow_read)
        orig_feed_live = b._feed_live_line

        def feed_live(line):
            orig_feed_live(line)
            if "CREATE_GAME" in line:
                seen_game_start.set()
                allow_complete.wait(3.0)

        b._feed_live_line = feed_live
        stdin_q = StdinQueue(['{"cmd":"replay_file","path":%s}\n' % __import__("json").dumps(str(self.sample_log))])
        sink = SilentStdout()
        self._start_real_run(b, stdin_q, sink)
        try:
            self._wait_until(lambda: b.replay_pending_path == str(self.sample_log))
            allow_read.set()
            self._wait_until(lambda: seen_game_start.is_set())
            self.assertTrue(b.history_catchup)
            self.assertTrue(b.state["inGame"], "historical game_start is transiently in-game")

            # Model becomes ready right between historical game_start and COMPLETE.
            model_gate.set()
            self._wait_until(lambda: b.model_ready)
            time.sleep(0.05)
            self.assertEqual(
                b.replay_pending_path,
                str(self.sample_log),
                "mid-catchup model readiness must keep the queued replay",
            )
            self.assertNotIn("取消", b.state["footer"])
            self.assertEqual(DecisionClient.instances[-1].requests, [])

            # Let COMPLETE/EOF finish catch-up; queued replay must auto-run.
            allow_complete.set()
            self._wait_until(
                lambda: not b.history_catchup and b.state.get("responseKind") == "advise",
                message="queued replay should auto-run after catch-up completes",
            )
            self.assertFalse(b.state["inGame"])
            self.assertIsNone(b.replay_pending_path)
            self.assertGreaterEqual(len(DecisionClient.instances[-1].requests), 1)
        finally:
            allow_complete.set()

    def test_partial_trailing_line_finishes_catchup_and_runs_replay(self):
        history = (
            "D 20:00:00.000 GameState.DebugPrintPower() - CREATE_GAME\n"
            "D 20:01:00.000 GameState.DebugPrintPower() - TAG_CHANGE Entity=1 tag=STATE value=COMPLETE\n"
            "D 20:02:00.000 GameState.DebugPrintPower() - PARTIAL_TRAILING_LINE_WITHOUT_NEWLINE"
        )
        session, power_log, model_gate, started, DecisionClient = self._prepare_real_run(history)
        allow_read = threading.Event()
        b = self._configure_bridge(session, power_log, allow_read)
        stdin_q = StdinQueue(['{"cmd":"replay_file","path":%s}\n' % __import__("json").dumps(str(self.sample_log))])
        sink = SilentStdout()
        self._start_real_run(b, stdin_q, sink)

        self._wait_until(lambda: b.replay_pending_path == str(self.sample_log))
        allow_read.set()
        self._wait_until(
            lambda: b.tracker.feed_count >= 2 and not b.history_catchup,
            message="catch-up must finish even with a partial trailing line",
        )
        self.assertEqual(b.replay_pending_path, str(self.sample_log))
        before = b.tracker.feed_count

        model_gate.set()
        self._wait_until(
            lambda: b.model_ready and b.state.get("responseKind") == "advise",
            message="queued replay should auto-run after partial-line catch-up",
        )
        self.assertIsNone(b.replay_pending_path)
        self.assertFalse(b.state["inGame"])
        self.assertGreaterEqual(len(DecisionClient.instances[-1].requests), 1)

        # Completing the partial line later must still be read normally.
        with power_log.open("a", encoding="utf-8") as fh:
            fh.write("\nD 22:00:00.000 GameState.DebugPrintPower() - NEXT_LINE_AFTER_PARTIAL\n")
            fh.flush()
        self._wait_until(
            lambda: b.tracker.feed_count >= before + 2,
            message="watcher should resume reading after the partial line is completed",
        )


class OfflineReplayFailureTests(BridgeTestBase):
    def test_offline_replay_ok_false_reports_offline_failure_without_polluting_live(self):
        b = self.make_bridge()
        b.running = True
        b.req_seq = 9
        b.replay_seq = 0
        b.state["inGame"] = False
        b.tracker.in_game = False
        daemon = FakeDaemon({"ok": False})
        req = {
            "type": "advise",
            "turn": 20,
            "ownHero": {"baseMana": 5, "tempMana": 0, "usedMana": 0},
            "ownHand": [],
        }

        b._run_replay_request(req, 0, daemon)

        self.assertEqual(b.state["phase"], "error")
        self.assertEqual(b.state["dotColor"], "rose")
        self.assertEqual(b.state["footer"], "离线回放评估失败")
        self.assertFalse(b.state["inGame"], "offline failure must not flip live inGame")
        self.assertEqual(b.req_seq, 9, "offline failure must not advance live request seq")

        # Live failure footer remains the original live path wording.
        live = self.make_bridge()
        live._apply_response({"ok": False})
        self.assertEqual(live.state["phase"], "error")
        self.assertEqual(live.state["footer"], "评估失败")

        # With a specific reason, the offline footer keeps the aligned prefix + detail.
        with_reason = self.make_bridge()
        with_reason.running = True
        with_reason.state["inGame"] = False
        with_reason.tracker.in_game = False
        with_reason._run_replay_request(req, 0, FakeDaemon({"ok": False, "error": "模拟推理失败"}))
        self.assertEqual(with_reason.state["phase"], "error")
        self.assertIn("离线回放评估失败", with_reason.state["footer"])
        self.assertIn("模拟推理失败", with_reason.state["footer"])
        self.assertFalse(with_reason.state["inGame"])


class CheckpointModeAdaptationTests(BridgeTestBase):
    V71_FILES = (
        "checkpoints/v7.1/v62_cardid_val/best_mw.pt",
        "checkpoints/v7.1/autonet_v4_pol/best.pt",
        "checkpoints/v7.1/autonet_v4_val/best.pt",
    )

    def _write_v71(self, root):
        self.write_file(root, "exp/v62/v71_baseline.json", b"{}")
        for rel in self.V71_FILES:
            self.write_file(root, rel, b"w" * 64)

    def _write_v7(self, root):
        self.write_file(
            root,
            "exp/v62/v7_baseline.json",
            b'{"checkpoints":{"policy":"checkpoints/v7/policy.pt","value":"checkpoints/v7/value.pt"}}',
        )
        self.write_file(root, "checkpoints/v7/policy.pt", b"v" * 32)
        self.write_file(root, "checkpoints/v7/value.pt", b"v" * 32)

    def _write_example_backend(self, root, backend_command=None):
        if backend_command is None:
            backend_command = [
                "python",
                "exp/autostone_advisor_bridge.py",
                "--worker",
                "--ckpt",
                "checkpoints/old.pt",
            ]
        self.write_file(
            root,
            "client/config.example.json",
            __import__("json").dumps({"backend_command": backend_command}).encode("utf-8"),
        )

    def test_v71_auto_rewrite_removes_ckpt_and_injects_flag(self):
        root = self.make_root("v71-auto")
        self._write_v71(root)
        self._write_example_backend(root)
        bridge = self.make_bridge_at(root)
        cmd = bridge.effective_profile["backend_command"]
        self.assertIn("--v71", cmd)
        self.assertIn("--worker", cmd)
        self.assertIn("exp/autostone_advisor_bridge.py", cmd)
        self.assertNotIn("--ckpt", cmd)
        self.assertFalse(any(arg.startswith("--ckpt") for arg in cmd))
        self.assertFalse(any("old.pt" in arg for arg in cmd))
        self.assertGreater(len(cmd), 2)
        self.assertTrue(self.hb._profile_uses_checkpoint_flags(bridge.effective_profile))
        signature = self.hb._backend_signature(bridge.effective_profile)
        self.assertIn("--v71", signature[1])
        changed = dict(bridge.effective_profile)
        changed["backend_command"] = list(cmd) + ["--device", "mps"]
        self.assertNotEqual(self.hb._backend_signature(changed), signature)

        # Empty model is accepted whenever --v71 is present, and profile hasModel is true.
        profile = dict(bridge.effective_profile)
        profile["model"] = ""
        bridge._DecisionClient = lambda profile, client_dir: FakeDaemon()
        bridge.running = True
        bridge._boot_model(bridge.boot_gen, profile)
        self.assertTrue(bridge.model_ready)
        self.assertIsNone(bridge.boot_error)
        bridge.effective_profile = profile
        self.assertTrue(bridge._build_profile_entries()[0]["hasModel"])

    def test_v7_auto_rewrite_when_default_model_missing_only(self):
        root = self.make_root("v7-auto")
        self._write_v7(root)
        self._write_example_backend(root)
        bridge = self.make_bridge_at(root)
        cmd = bridge.effective_profile["backend_command"]
        self.assertIn("--v7", cmd)
        self.assertNotIn("--ckpt", cmd)
        self.assertNotIn("--v71", cmd)
        self.assertIn("--worker", cmd)
        self.assertGreater(len(cmd), 2)

        # When the legacy default model exists, keep the old single-file path untouched.
        legacy_root = self.make_root("v7-legacy-model")
        self._write_v7(legacy_root)
        self._write_example_backend(legacy_root)
        self.write_file(legacy_root, "client/fake.pt", b"legacy")
        legacy_bridge = self.make_bridge_at(legacy_root)
        legacy_cmd = legacy_bridge.effective_profile["backend_command"]
        self.assertIn("--ckpt", legacy_cmd)
        self.assertNotIn("--v7", legacy_cmd)
        self.assertNotIn("--v71", legacy_cmd)

    def test_explicit_config_model_or_backend_is_preserved(self):
        root = self.make_root("explicit-model")
        self._write_v71(root)
        self._write_example_backend(root)
        self.write_file(root, "client/custom.pt", b"custom")
        self.write_file(root, "client/config.json", b'{"model":"custom.pt"}')
        bridge = self.make_bridge_at(root)
        cmd = bridge.effective_profile["backend_command"]
        self.assertEqual(bridge.effective_profile["model"], "custom.pt")
        self.assertIn("--ckpt", cmd)
        self.assertNotIn("--v71", cmd)

        backend_root = self.make_root("explicit-backend")
        self._write_v71(backend_root)
        self._write_example_backend(backend_root)
        self.write_file(
            backend_root,
            "client/config.json",
            b'{"backend_command":["python","exp/autostone_advisor_bridge.py","--v7"]}',
        )
        backend_bridge = self.make_bridge_at(backend_root)
        backend_cmd = backend_bridge.effective_profile["backend_command"]
        self.assertIn("--v7", backend_cmd)
        self.assertNotIn("--v71", backend_cmd)
        self.assertNotIn("--ckpt", backend_cmd)
        profile = dict(backend_bridge.effective_profile)
        profile["model"] = ""
        backend_bridge._DecisionClient = lambda profile, client_dir: FakeDaemon()
        backend_bridge.running = True
        backend_bridge._boot_model(backend_bridge.boot_gen, profile)
        self.assertTrue(backend_bridge.model_ready)
        backend_bridge.effective_profile = profile
        self.assertTrue(backend_bridge._build_profile_entries()[0]["hasModel"])

        # Only legacy single .pt present (no v7/v7.1 baselines): no rewrite.
        legacy_root = self.make_root("legacy-only")
        self._write_example_backend(legacy_root)
        self.write_file(legacy_root, "checkpoints/old.pt", b"legacy")
        self.write_file(legacy_root, "client/fake.pt", b"legacy")
        legacy_bridge = self.make_bridge_at(legacy_root)
        legacy_cmd = legacy_bridge.effective_profile["backend_command"]
        self.assertIn("--ckpt", legacy_cmd)
        self.assertNotIn("--v71", legacy_cmd)
        self.assertNotIn("--v7", legacy_cmd)

    def _recording_decision_client(self):
        captured = []

        class RecordingDaemon(FakeDaemon):
            def __init__(self, profile, client_dir):
                super().__init__()
                self.profile = profile
                captured.append(profile)

        return captured, RecordingDaemon

    def test_config_example_supplies_backend_command_for_empty_or_non_model_user_config(self):
        for user_config in ({}, {"logs_root": "other"}):
            root = self.make_root("example-fill")
            self._write_v71(root)
            self._write_example_backend(root)
            self.write_file(
                root,
                "client/config.json",
                __import__("json").dumps(user_config).encode("utf-8"),
            )
            bridge = self.make_bridge_at(root)
            cmd = bridge.effective_profile["backend_command"]
            self.assertIn("--v71", cmd)
            self.assertIn("exp/autostone_advisor_bridge.py", cmd)
            self.assertIn("--worker", cmd)
            self.assertNotIn("--ckpt", cmd)
            self.assertNotEqual(cmd, ["--v71"])
            self.assertGreater(len(cmd), 2)
            self.assertTrue(self.hb._profile_has_model(bridge.effective_profile))
            bridge.effective_profile["model"] = ""
            captured, Recorder = self._recording_decision_client()
            bridge._DecisionClient = Recorder
            bridge.running = True
            bridge._boot_model(bridge.boot_gen, dict(bridge.effective_profile))
            self.assertTrue(bridge.model_ready)
            self.assertEqual(len(captured), 1)
            self.assertIn("--v71", captured[0]["backend_command"])
            self.assertNotEqual(captured[0]["backend_command"], ["--v71"])
            bridge.effective_profile = captured[0]
            self.assertTrue(bridge._build_profile_entries()[0]["hasModel"])

    def test_missing_config_example_and_backend_command_never_marks_flag_only_ready(self):
        # Even with complete v7.1 weights, no executable command means no auto flag injection.
        root = self.make_root("no-example-no-command")
        self._write_v71(root)
        bridge = self.make_bridge_at(root)
        cmd = bridge.effective_profile["backend_command"]
        self.assertEqual(cmd, [])
        self.assertNotIn("--v71", cmd)
        self.assertNotEqual(cmd, ["--v71"])

        self.write_file(root, "client/config.json", b'{"model":""}')
        bridge_empty = self.make_bridge_at(root)
        self.assertEqual(bridge_empty.effective_profile["backend_command"], [])
        self.assertFalse(self.hb._profile_has_model(bridge_empty.effective_profile))
        bridge_empty.effective_profile = dict(bridge_empty.effective_profile)
        bridge_empty.effective_profile["model"] = ""
        bridge_empty.effective_profile["backend_command"] = ["--v71"]
        self.assertFalse(self.hb._profile_has_model(bridge_empty.effective_profile))
        self.assertFalse(bridge_empty._build_profile_entries()[0]["hasModel"])
        bridge_empty._DecisionClient = lambda profile, client_dir: FakeDaemon()
        bridge_empty.running = True
        bridge_empty._boot_model(bridge_empty.boot_gen, dict(bridge_empty.effective_profile))
        self.assertFalse(bridge_empty.model_ready)
        self.assertIn("尚未指定模型", bridge_empty.boot_error or "")
        bridge_empty.effective_profile["backend_command"] = []
        self.assertFalse(self.hb._profile_has_model(bridge_empty.effective_profile))
        self.assertFalse(bridge_empty._build_profile_entries()[0]["hasModel"])

    def test_rewrite_handles_quoted_ckpt_path_and_template_v62(self):
        root = self.make_root("quoted-v62")
        self._write_v71(root)
        backend_string = 'python exp/autostone_advisor_bridge.py --ckpt "old path/model.pt" --v62 --worker'
        self._write_example_backend(root, backend_string)
        bridge = self.make_bridge_at(root)
        cmd = bridge.effective_profile["backend_command"]
        self.assertIn("--v71", cmd)
        self.assertIn("--worker", cmd)
        self.assertIn("exp/autostone_advisor_bridge.py", cmd)
        self.assertNotIn("--ckpt", cmd)
        self.assertNotIn("--v62", cmd)
        self.assertFalse(any("old path" in arg or "model.pt" in arg for arg in cmd))
        self.assertGreater(len(cmd), 2)
        rewritten = self.hb._rewrite_backend_command(
            'python script.py --ckpt "old path/model.pt" --v62 --v7 --worker', "--v71"
        )
        self.assertEqual(
            rewritten,
            ["python", "script.py", "--worker", "--v71"],
        )
        self.assertEqual(self.hb._command_args('--ckpt "old path/model.pt"')[1], "old path/model.pt")

    def _write_multi_profile_example(self, root):
        example = {
            "active_profile": "克苏恩德",
            "backend_cwd": "exp",
            "decks": "decks",
            "backend_command": [
                "python",
                "exp/autostone_advisor_bridge.py",
                "--worker",
            ],
            "profiles": {
                "克苏恩德": {
                    "deck_name": "克苏恩德",
                    "deck_code": "AAECAThunDeckCode",
                    "own_deck_cards": ["C_THUN_01", "C_THUN_02"],
                    "model": "thun.pt",
                    "backend_command": [
                        "python",
                        "exp/autostone_advisor_bridge.py",
                        "--ckpt",
                        "thun.pt",
                    ],
                },
                "蛋战": {
                    "deck_name": "蛋战",
                    "deck_code": "AAECEggDeckCode",
                    "own_deck_cards": ["EGG_01"],
                },
            },
        }
        self.write_file(
            root,
            "client/config.example.json",
            __import__("json").dumps(example).encode("utf-8"),
        )

    def test_flat_legacy_config_does_not_inherit_example_profiles(self):
        root = self.make_root("flat-legacy")
        self._write_multi_profile_example(root)
        user_flat = {
            "deck_name": "蛋战",
            "deck_code": "AAECEggWarriorEggDeck",
            "own_deck_cards": ["EGG_106", "EGG_107", "EGG_108"],
            "model": "old-egg.pt",
            "backend_command": [
                "python",
                "exp/autostone_advisor_bridge.py",
                "--ckpt",
                "old path/old-egg.pt",
            ],
            "logs_root": "other",
        }
        self.write_file(
            root,
            "client/config.json",
            __import__("json").dumps(user_flat).encode("utf-8"),
        )
        bridge = self.make_bridge_at(root)
        # Example profiles/active_profile must not be injected into flat config.
        self.assertFalse(bridge.cfg.get("profiles"))
        self.assertNotEqual(bridge.cfg.get("active_profile"), "克苏恩德")
        self.assertEqual(bridge.cfg.get("active_profile"), "蛋战")
        # Runtime defaults missing from the flat config are still filled from the example.
        self.assertEqual(bridge.cfg.get("backend_cwd"), "exp")
        self.assertEqual(bridge.cfg.get("decks"), "decks")
        # User flat deck fields win end-to-end (effective profile + tracker).
        self.assertEqual(bridge.cfg.get("deck_name"), "蛋战")
        self.assertEqual(bridge.cfg.get("deck_code"), user_flat["deck_code"])
        self.assertEqual(bridge.cfg.get("own_deck_cards"), user_flat["own_deck_cards"])
        self.assertEqual(bridge.effective_profile["deck_name"], "蛋战")
        self.assertEqual(bridge.effective_profile["deck_code"], user_flat["deck_code"])
        self.assertEqual(
            bridge.effective_profile["own_deck_cards"], user_flat["own_deck_cards"]
        )
        self.assertEqual(bridge.effective_profile["model"], "old-egg.pt")
        self.assertIn("--ckpt", bridge.effective_profile["backend_command"])
        self.assertNotIn("--v71", bridge.effective_profile["backend_command"])
        self.assertEqual(bridge.tracker.deck_name, "蛋战")
        self.assertEqual(bridge.tracker.deck_code, user_flat["deck_code"])
        self.assertEqual(bridge.tracker.own_deck_cards, user_flat["own_deck_cards"])

    def test_template_profiles_still_fill_empty_and_non_model_user_config(self):
        for user_config in ({}, {"logs_root": "other"}):
            root = self.make_root("template-profiles")
            self._write_multi_profile_example(root)
            self.write_file(
                root,
                "client/config.json",
                __import__("json").dumps(user_config).encode("utf-8"),
            )
            bridge = self.make_bridge_at(root)
            self.assertTrue(bridge.cfg.get("profiles"))
            self.assertEqual(bridge.cfg.get("active_profile"), "克苏恩德")
            self.assertEqual(bridge.effective_profile["deck_name"], "克苏恩德")
            self.assertEqual(
                bridge.effective_profile["deck_code"], "AAECAThunDeckCode"
            )
            self.assertEqual(bridge.tracker.deck_name, "克苏恩德")

    def test_rewrite_handles_ckpt_equals_quoted_path(self):
        self.assertEqual(
            self.hb._command_args(
                'python script.py --ckpt="old path/model.pt" --worker'
            ),
            ["python", "script.py", "--ckpt=old path/model.pt", "--worker"],
        )
        self.assertEqual(
            self.hb._rewrite_backend_command(
                'python script.py --ckpt="old path/model.pt" --v62 --worker',
                "--v71",
            ),
            ["python", "script.py", "--worker", "--v71"],
        )
        root = self.make_root("ckpt-equals-quoted")
        self._write_v71(root)
        backend_string = 'python exp/autostone_advisor_bridge.py --ckpt="old path/model.pt" --v62 --worker'
        self._write_example_backend(root, backend_string)
        bridge = self.make_bridge_at(root)
        cmd = bridge.effective_profile["backend_command"]
        self.assertIn("--v71", cmd)
        self.assertIn("--worker", cmd)
        self.assertIn("exp/autostone_advisor_bridge.py", cmd)
        self.assertNotIn("--ckpt", cmd)
        self.assertNotIn("--v62", cmd)
        self.assertFalse(
            any("old path" in arg or "model.pt" in arg or "path/model.pt" in arg for arg in cmd),
            cmd,
        )
        self.assertGreater(len(cmd), 2)

    def test_empty_model_allowed_for_all_checkpoint_flags_only(self):
        for flag in ("--v71", "--v7.1", "--v7", "--v62"):
            bridge = self.make_bridge()
            profile = dict(bridge.effective_profile)
            profile["model"] = ""
            profile["backend_command"] = ["python", "exp/autostone_advisor_bridge.py", flag]
            bridge._DecisionClient = lambda profile, client_dir: FakeDaemon()
            bridge.running = True
            bridge._boot_model(bridge.boot_gen, profile)
            self.assertTrue(bridge.model_ready, f"{flag} should boot with empty model")
            self.assertIsNone(bridge.boot_error, f"{flag} should not report boot error")
            bridge.effective_profile = profile
            self.assertTrue(
                bridge._build_profile_entries()[0]["hasModel"],
                f"{flag} should mark hasModel true",
            )

        missing = self.make_bridge()
        profile = dict(missing.effective_profile)
        profile["model"] = ""
        profile["backend_command"] = ["python", "exp/autostone_advisor_bridge.py"]
        missing._DecisionClient = lambda profile, client_dir: FakeDaemon()
        missing.running = True
        missing._boot_model(missing.boot_gen, profile)
        self.assertFalse(missing.model_ready)
        self.assertIn("尚未指定模型", missing.boot_error or "")


class AssembleChoiceTests(BridgeTestBase):
    def _assemble_request(self, body="BODY_1"):
        return {
            "type": "choose",
            "choiceLayout": "assemble",
            "assembleBodyCardId": body,
            "choiceOptions": [
                {
                    "entityId": 101,
                    "cardId": "CARD_A",
                    "assembleSide": "left",
                    "assembleSlot": "first",
                },
                {
                    "entityId": 102,
                    "cardId": "CARD_B",
                    "assembleSide": "right",
                    "assembleSlot": "second",
                },
            ],
        }

    def _assemble_response(self):
        return {
            "ok": True,
            "type": "choose",
            "source": "SRC",
            "elapsedMs": 10,
            "options": [
                {"entityId": 101, "cardId": "CARD_A", "cost": 2, "delta": 5.5},
                {"entityId": 102, "cardId": "CARD_B", "cost": 3, "delta": 1.2},
            ],
        }

    def _prime_names(self, bridge):
        bridge.names = {
            "BODY_1": "本体卡",
            "CARD_A": "左前半卡",
            "CARD_B": "右后半卡",
            "SRC": "来源卡",
        }

    def test_live_assemble_choice_displays_position_annotations(self):
        bridge = self.make_bridge()
        self._prime_names(bridge)
        bridge.running = True
        bridge.req_seq = 1
        bridge._run_request(self._assemble_request(), 1, FakeDaemon(self._assemble_response()))
        self.assertEqual(bridge.state["responseKind"], "choose")
        self.assertEqual(bridge.state["posteriorText"], "组装建议（本体：本体卡）")
        self.assertEqual(bridge.state["choose"]["sourceName"], "本体卡")
        options = bridge.state["choose"]["options"]
        self.assertEqual(len(options), 2)
        self.assertEqual(options[0]["name"], "左前半卡（左 · 前半）")
        self.assertEqual(options[1]["name"], "右后半卡（右 · 后半）")
        self.assertEqual(
            options[0]["scoreText"],
            "最优",
            "candidate score format must stay compatible",
        )
        for opt in options:
            self.assertEqual(
                set(opt.keys()),
                {"index", "cardId", "name", "cost", "scoreText", "lethal", "isBest"},
            )
        self.assertEqual(bridge.state["footer"], "组装推荐完成 · 0.01 秒")

    def test_replay_assemble_choice_also_uses_assemble_meta(self):
        bridge = self.make_bridge()
        self._prime_names(bridge)
        bridge.running = True
        bridge.replay_seq = 1
        bridge.tracker.in_game = False
        bridge.state["inGame"] = False
        bridge._run_replay_request(
            self._assemble_request(), 1, FakeDaemon(self._assemble_response())
        )
        self.assertEqual(bridge.state["posteriorText"], "组装建议（本体：本体卡）")
        self.assertEqual(bridge.state["choose"]["sourceName"], "本体卡")
        self.assertEqual(bridge.state["footer"], "组装推荐完成 · 0.01 秒")

    def test_assemble_without_body_falls_back_to_source_name(self):
        bridge = self.make_bridge()
        self._prime_names(bridge)
        bridge.running = True
        bridge.req_seq = 1
        bridge._run_request(
            self._assemble_request(body=""), 1, FakeDaemon(self._assemble_response())
        )
        self.assertEqual(bridge.state["posteriorText"], "组装建议")
        self.assertEqual(bridge.state["choose"]["sourceName"], "来源卡")

    def test_normal_discover_choice_display_is_unchanged(self):
        bridge = self.make_bridge()
        self._prime_names(bridge)
        bridge.running = True
        bridge.req_seq = 1
        request = {
            "type": "choose",
            "choiceLayout": "discover",
            "choiceOptions": [],
        }
        response = {
            "ok": True,
            "type": "choose",
            "source": "SRC",
            "elapsedMs": 20,
            "options": [
                {"entityId": 101, "cardId": "CARD_A", "cost": 2, "delta": 5.5},
            ],
        }
        bridge._run_request(request, 1, FakeDaemon(response))
        self.assertEqual(bridge.state["posteriorText"], "发现 / 抉择建议（来源：来源卡）")
        self.assertEqual(bridge.state["choose"]["sourceName"], "来源卡")
        self.assertEqual(bridge.state["choose"]["options"][0]["name"], "左前半卡")
        self.assertEqual(bridge.state["footer"], "发现推荐完成 · 0.02 秒")


class PausedGateTests(BridgeTestBase):
    def test_paused_blocks_manual_advise_and_winrate(self):
        b = self.make_bridge()
        b.model_ready = True
        daemon = FakeDaemon()
        b.daemon = daemon
        b.tracker.in_game = True
        b.paused = True
        b.paused_reason = "仅支持标准模式，当前非标准对局已暂停"
        submitted = []
        b._submit_advice = lambda req: submitted.append(req)

        b._manual_advise()
        self.assertEqual(submitted, [])
        self.assertIn("暂停", b.state["footer"])

        b._manual_winrate()
        self.assertEqual(daemon.winrate_calls, 0)
        self.assertIn("暂停", b.state["footer"])

        b.paused = False
        b.paused_reason = None
        b._manual_advise()
        self.assertEqual(len(submitted), 1)


if __name__ == "__main__":
    unittest.main()
