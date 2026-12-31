"""The notebook's replay rules on their own, without the database: events are
handed straight to build_notebook, so each rule in app/notebook/service.py
can be checked in isolation (order, ties, reopening, sorting, progress)."""

from datetime import datetime, timedelta
from types import SimpleNamespace

import pytest

from app.notebook import review as review_module
from app.notebook import service
from app.notebook.service import Entry, Notebook, _Event, build_notebook, concept_key

T0 = datetime(2026, 12, 1, 9, 0, 0)
MAP_OLD, MAP_NEW = 1, 2


def node(label, map_id=MAP_OLD, node_id=None):
    return SimpleNamespace(label=label, map_id=map_id,
                           id=node_id if node_id is not None else hash((label, map_id)) % 10**6)


def flag(status):
    return SimpleNamespace(status=status)


def at(minutes):
    return T0 + timedelta(minutes=minutes)


def opened(n, minutes, status="incorrect", order=None):
    return _Event(at(minutes), order if order is not None else minutes, "open", n, flag(status))


def fixed(n, minutes, order=None):
    return _Event(at(minutes), order if order is not None else minutes, "fix", n)


def missed(n, minutes, order=None):
    return _Event(at(minutes), order if order is not None else minutes, "miss", n)


@pytest.fixture
def replay(monkeypatch):
    """replay(events, newest_nodes=None) -> Notebook, with no database."""

    def run(events, newest_nodes=None):
        monkeypatch.setattr(service, "_flag_events", lambda db, u, c: list(events))
        monkeypatch.setattr(service, "_quiz_events", lambda db, u, c: [])
        newest = (SimpleNamespace(id=MAP_NEW, nodes=newest_nodes)
                  if newest_nodes is not None else None)
        monkeypatch.setattr(service, "_newest_map", lambda db, u, c: newest)
        return build_notebook(None, 1, 1)

    return run


# --- concept_key and weakness --------------------------------------------------------


@pytest.mark.parametrize("label", ["Write-through", "write-through", "  WRITE-THROUGH ",
                                   "Write-Through\t"])
def test_concept_key_ignores_case_and_outer_spaces(label):
    assert concept_key(label) == "write-through"


def test_concept_key_collapses_inner_spaces():
    assert concept_key("Translation   lookaside\nbuffer") == "translation lookaside buffer"


def test_concept_key_keeps_different_words_apart():
    assert concept_key("write back") != concept_key("write-back")


def test_weakness_counts_red_double():
    e = Entry(key="k", label="K", node=node("K"))
    assert e.weakness == 0
    e.red_count, e.gray_count, e.quiz_misses = 2, 1, 3
    assert e.weakness == 2 * 2 + 1 + 3


# --- Replay rules ------------------------------------------------------------------


def test_no_events_and_no_map_is_an_empty_notebook(replay):
    nb = replay([])
    assert isinstance(nb, Notebook)
    assert nb.open_items == [] and nb.fixed_items == []
    assert nb.newest_map_id is None and nb.concept_count == 0 and nb.correct_count == 0


def test_no_events_with_a_map_counts_its_concepts(replay):
    nb = replay([], newest_nodes=[node("A", MAP_NEW), node("B", MAP_NEW), node("b ", MAP_NEW)])
    # "B" and "b " are one concept.
    assert nb.newest_map_id == MAP_NEW and nb.concept_count == 2


def test_red_opens_a_concept(replay):
    a = node("Cache")
    nb = replay([opened(a, 0)])
    [item] = nb.open_items
    assert item.color == "red" and item.red_count == 1 and item.opened_at == at(0)


def test_gray_opens_a_concept_as_gray(replay):
    nb = replay([opened(node("Cache"), 0, "missing")])
    assert nb.open_items[0].color == "gray" and nb.open_items[0].gray_count == 1


def test_the_latest_color_wins_but_counts_add_up(replay):
    a = node("Cache")
    nb = replay([opened(a, 0, "missing"), opened(a, 5, "incorrect"), opened(a, 9, "missing")])
    [item] = nb.open_items
    assert item.color == "gray"
    assert item.red_count == 1 and item.gray_count == 2


def test_opened_at_is_the_start_of_the_current_stretch(replay):
    a = node("Cache")
    nb = replay([opened(a, 0), opened(a, 10)])
    assert nb.open_items[0].opened_at == at(0)


def test_open_then_fix_moves_it_to_fixed(replay):
    a = node("Cache")
    nb = replay([opened(a, 0), fixed(a, 5)])
    assert nb.open_items == []
    [item] = nb.fixed_items
    assert item.fixed_at == at(5) and item.color is None


def test_a_fix_with_nothing_open_is_not_listed(replay):
    nb = replay([fixed(node("Cache"), 0)])
    assert nb.open_items == [] and nb.fixed_items == []


def test_reopening_clears_the_fix_and_restarts_the_stretch(replay):
    a = node("Cache")
    nb = replay([opened(a, 0), fixed(a, 5), opened(a, 20, "missing")])
    assert nb.fixed_items == []
    [item] = nb.open_items
    assert item.opened_at == at(20) and item.fixed_at is None
    assert item.red_count == 1 and item.gray_count == 1


def test_a_second_fix_moves_the_fixed_time(replay):
    a = node("Cache")
    nb = replay([opened(a, 0), fixed(a, 5), opened(a, 10), fixed(a, 15)])
    assert nb.fixed_items[0].fixed_at == at(15)


def test_quiz_misses_do_not_open_a_concept(replay):
    nb = replay([missed(node("Cache"), 0), missed(node("Cache"), 1)])
    assert nb.open_items == [] and nb.fixed_items == []


def test_quiz_misses_make_an_open_concept_weaker(replay):
    a, b = node("A"), node("B")
    nb = replay([opened(a, 0), opened(b, 1), missed(b, 2), missed(b, 3)])
    assert [e.label for e in nb.open_items] == ["B", "A"]
    assert nb.open_items[0].quiz_misses == 2


def test_events_are_replayed_in_time_order_not_list_order(replay):
    a = node("Cache")
    # Given out of order: the fix happened last.
    nb = replay([fixed(a, 10), opened(a, 0)])
    assert nb.open_items == [] and nb.fixed_items[0].fixed_at == at(10)


def test_ties_in_time_are_broken_by_order(replay):
    a = node("Cache")
    # Same minute: the open (order 1) comes before the fix (order 2).
    nb = replay([fixed(a, 0, order=2), opened(a, 0, order=1)])
    assert nb.open_items == [] and len(nb.fixed_items) == 1
    # The other way round, the concept stays open.
    nb = replay([fixed(a, 0, order=1), opened(a, 0, order=2)])
    assert len(nb.open_items) == 1


def test_labels_that_differ_only_in_case_are_one_concept(replay):
    nb = replay([opened(node("TLB"), 0), opened(node("tlb "), 1, "missing")])
    [item] = nb.open_items
    assert item.red_count == 1 and item.gray_count == 1


# --- Sorting -------------------------------------------------------------------------


def test_red_comes_before_gray_even_when_gray_is_weaker(replay):
    g, r = node("Gray one"), node("Red one")
    events = [opened(g, 0, "missing"), opened(g, 1, "missing"), opened(g, 2, "missing"),
              opened(r, 3)]
    nb = replay(events)
    assert [e.label for e in nb.open_items] == ["Red one", "Gray one"]


def test_within_a_color_the_weaker_comes_first(replay):
    a, b = node("A"), node("B")
    nb = replay([opened(a, 0), opened(b, 1), opened(b, 2)])
    assert [e.label for e in nb.open_items] == ["B", "A"]


def test_equal_weakness_puts_the_longest_open_first(replay):
    a, b = node("A"), node("B")
    nb = replay([opened(b, 0), opened(a, 5)])
    assert [e.label for e in nb.open_items] == ["B", "A"]


def test_full_tie_is_broken_by_label(replay):
    b, a = node("Beta"), node("Alpha")
    nb = replay([opened(b, 0, order=1), opened(a, 0, order=2)])
    assert [e.label for e in nb.open_items] == ["Alpha", "Beta"]


def test_fixed_items_are_newest_first(replay):
    a, b = node("A"), node("B")
    nb = replay([opened(a, 0), opened(b, 1), fixed(a, 9), fixed(b, 5)])
    assert [e.label for e in nb.fixed_items] == ["A", "B"]


# --- The newest map and progress -------------------------------------------------------


def test_an_entry_follows_its_concept_to_the_newest_map(replay):
    old = node("write-back", MAP_OLD, node_id=10)
    new = node("Write-Back", MAP_NEW, node_id=20)
    nb = replay([opened(old, 0)], newest_nodes=[new])
    [item] = nb.open_items
    assert item.node is new and item.label == "Write-Back"


def test_a_concept_missing_from_the_newest_map_keeps_its_old_node(replay):
    old = node("Paging", MAP_OLD, node_id=10)
    nb = replay([opened(old, 0)], newest_nodes=[node("Caches", MAP_NEW)])
    assert nb.open_items[0].node is old


def test_progress_counts_only_concepts_right_on_the_newest_map(replay):
    a_old, b_old = node("A"), node("B")
    newest = [node("A", MAP_NEW), node("C", MAP_NEW)]
    events = [fixed(a_old, 0), fixed(b_old, 1)]  # B is not on the newest map
    nb = replay(events, newest_nodes=newest)
    assert nb.concept_count == 2 and nb.correct_count == 1


def test_progress_drops_a_concept_that_was_wrong_again(replay):
    a = node("A", MAP_NEW)
    nb = replay([fixed(a, 0), opened(a, 5)], newest_nodes=[a])
    assert nb.correct_count == 0


# --- Review queue ---------------------------------------------------------------------


def entry_on(label, map_id, node_id):
    return Entry(key=concept_key(label), label=label,
                 node=SimpleNamespace(label=label, map_id=map_id, id=node_id), open=True)


def test_review_keeps_only_concepts_on_the_newest_map_and_caps_the_list(monkeypatch):
    on_map = [entry_on(f"C{i}", MAP_NEW, i) for i in range(15)]
    off_map = [entry_on("Old", MAP_OLD, 99)]
    nb = Notebook(open_items=off_map + on_map, newest_map_id=MAP_NEW)
    monkeypatch.setattr(review_module, "build_notebook", lambda db, u, c: nb)
    monkeypatch.setattr(review_module, "_quiz_to_retake",
                        lambda db, u, node_id: 500 + node_id if node_id % 2 else None)
    result = review_module.build_review(None, 1, 1)
    assert len(result.items) == review_module.MAX_REVIEW_ITEMS
    assert [i.entry.label for i in result.items] == [f"C{i}" for i in range(10)]
    assert result.open_count == 16 and result.skipped_count == 1
    assert [i.quiz_id for i in result.items[:3]] == [None, 501, None]


def test_review_of_an_empty_notebook(monkeypatch):
    monkeypatch.setattr(review_module, "build_notebook",
                        lambda db, u, c: Notebook(newest_map_id=None))
    result = review_module.build_review(None, 1, 1)
    assert result.items == [] and result.open_count == 0 and result.skipped_count == 0
