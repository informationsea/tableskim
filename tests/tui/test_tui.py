"""End-to-end tests of the terminal UI (Linux only).

Each test runs `tableskim -t` in a pseudo-terminal (tui_harness.Tui) and
waits for text on the screen, never for fixed periods. Run by ctest as
tableskim-tui-tests, or by hand:

    python3 tests/tui/test_tui.py --tableskim build/debug/tableskim \
        --demo-data demo/data [unittest options, e.g. -k histogram]

Needs pyte (python3-pyte, or `pip install -r tests/tui/requirements.txt`).
"""

import argparse
import os
import re
import shutil
import sys
import tempfile
import unittest

import pyte

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from tui_harness import TerminalStream, Tui  # noqa: E402

TABLESKIM = None
DEMO_DATA = None


def status(tui):
    """The status line, at the bottom of the screen."""
    return tui.line(tui.lines - 1)


class TerminalStreamTest(unittest.TestCase):
    def test_dcs_query_is_not_drawn_at_any_read_boundary(self):
        # FTXUI requests the cursor style before drawing its first frame.
        data = b"\x1bP$q q\x1b\\\x1b[31mheader\x1b[0m"
        for split in range(len(data) + 1):
            with self.subTest(split=split):
                screen = pyte.Screen(30, 2)
                stream = TerminalStream(screen)
                stream.feed(data[:split])
                stream.feed(data[split:])
                self.assertEqual(screen.display[0].rstrip(), "header")
                self.assertEqual(screen.buffer[0][0].fg, "red")

    def test_dcs_query_split_into_individual_bytes_preserves_utf8(self):
        screen = pyte.Screen(30, 2)
        stream = TerminalStream(screen)
        for byte in "前\x1bP$q q\x1b\\後".encode():
            stream.feed(bytes([byte]))
        self.assertEqual(screen.display[0].rstrip(), "前後")


class TuiTestCase(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.mkdtemp(prefix="tableskim-tui-test-")
        self.addCleanup(shutil.rmtree, self.temp, ignore_errors=True)

    def run_tui(self, path, *args):
        tui = Tui(TABLESKIM, path, args)
        self.addCleanup(tui.close)
        tui.start()
        return tui

    def demo(self, name):
        return os.path.join(DEMO_DATA, name)

    def temp_file(self, name, text):
        path = os.path.join(self.temp, name)
        with open(path, "w", encoding="utf-8", newline="") as out:
            out.write(text)
        return path


class OpenAndQuitTest(TuiTestCase):
    def test_shows_the_file_and_quits(self):
        tui = self.run_tui(self.demo("normal.csv"))
        tui.wait_text("54 rows × 9 cols")
        self.assertIn("Sakura Brown", tui.text())
        tui.send("q")
        self.assertEqual(tui.wait_exit(), 0)


class FirstRowTest(TuiTestCase):
    def test_h_switches_from_the_guess_and_back(self):
        tui = self.run_tui(self.demo("normal.csv"))
        # PTY reads can stop halfway through a frame, before the header marker.
        tui.wait_for(
            lambda _: "54 rows × 9 cols" in status(tui) and "│ header" in status(tui),
            what="the guessed header and 54 rows in the status bar",
        )
        tui.send("H")
        tui.wait_for(
            lambda _: "55 rows × 9 cols" in status(tui)
            and "First row is data (H: guess again)" in status(tui)
            and "│ header" not in status(tui)
            and "│ ? help" in status(tui),
            what="55 data rows without a header in the status bar",
        )
        tui.send("H")
        tui.wait_for(
            lambda _: "54 rows × 9 cols" in status(tui)
            and "First row: header if it looks like one (H: switch)" in status(tui)
            and "│ header" in status(tui),
            what="the restored automatic header and 54 rows in the status bar",
        )

    def test_header_option(self):
        tui = self.run_tui(self.demo("normal.csv"), "--header", "no")
        tui.wait_text("55 rows")
        tui.send("H")
        tui.wait_text("First row: header if it looks like one (H: switch)")


class ColumnWidthTest(TuiTestCase):
    def open_text(self, text):
        tui = self.run_tui(self.temp_file("long.csv", f"id,note,last\n1,{text},z\n2,b,z\n"))
        tui.wait_text("2 rows")
        return tui

    def test_a_text_that_fits_the_screen_is_shown_whole(self):
        text = "x" * 90 + "END"
        self.open_text(text).wait_text(text)

    def test_a_wide_text_longer_than_256_bytes_is_shown_whole(self):
        text = "あ" * 95 + "終"  # 192 columns, 288 bytes
        tui = self.run_tui(self.temp_file("wide.csv", f"id,note\n1,{text}\n2,b\n"))
        tui.resize(220)
        # pyte keeps an empty cell after each wide character.
        tui.wait_for(lambda screen: text in screen.replace(" ", ""), what="the whole text")

    def test_a_column_is_at_most_as_wide_as_the_screen(self):
        tui = self.open_text("x" * 500)
        tui.send("right")  # scrolls "note" to the left edge

        def fills(columns):
            # Row number "1 ", separator, " xxx… " and the separator at the screen's edge.
            row = "1 │ " + "x" * (columns - 7) + "… │"
            return lambda screen: row in screen.split("\n")

        tui.wait_for(fills(120), what="the column as wide as the screen")
        tui.send(">", ">")
        tui.send("<")
        tui.wait_for(lambda screen: "x" * 111 + "… │" in screen and "x" * 112 not in screen,
                     what="the column narrowed from the screen's width")

    def test_the_limit_follows_the_size_of_the_terminal(self):
        tui = self.open_text("x" * 500)
        tui.send("right")
        for columns in (120, 60, 200):
            if columns != tui.columns:
                tui.resize(columns)
            row = "1 │ " + "x" * (columns - 7) + "… │"
            tui.wait_for(lambda screen: row in screen.split("\n"), what=f"the column {columns} wide")

    def test_widening_at_the_limit_keeps_the_width_for_a_larger_terminal(self):
        tui = self.open_text("x" * 500)
        tui.send("right")
        tui.resize(60)
        tui.wait_for(lambda screen: "1 │ " + "x" * 53 + "… │" in screen, what="the column 60 wide")
        tui.send(">")
        tui.resize(200)
        tui.wait_for(lambda screen: "1 │ " + "x" * 193 + "… │" in screen, what="the column 200 wide")

    def test_frozen_columns_leave_room_for_the_cursor(self):
        path = self.temp_file("frozen.csv", f"a,b,c\n{'x' * 500},{'y' * 500},SEEN\n1,2,3\n")
        tui = self.run_tui(path)
        tui.wait_text("2 rows")
        tui.send("|", "right")
        tui.wait_for(lambda screen: "x… ┃ yyyyyyyy" in screen, what="the second column beside the frozen one")
        tui.send("|", "right")  # freezes both
        tui.wait_for(lambda screen: "x… │ y" in screen and "y… ┃ SEEN" in screen,
                     what="the third column beside two frozen ones")
        tui.resize(60)
        tui.wait_for(lambda screen: "x… │ y" in screen and "y… ┃ SEEN" in screen,
                     what="the third column on a smaller screen")

    def test_frozen_columns_share_the_screen_when_the_others_are_hidden(self):
        path = self.temp_file("frozen.csv", f"a,b,c\n{'x' * 500},SEEN,END\n1,2,3\n")
        tui = self.run_tui(path)
        tui.wait_text("2 rows")
        tui.send("right", "|", "right", "x")  # freezes "a" and "b", hides "c"
        tui.wait_for(lambda screen: "R1C2" in status(tui) and "x… │ SEEN" in screen and "END" not in screen,
                     what="the cursor's column beside the other frozen one")

    def drag(self, tui, start, end, y=0):
        """Drags from column `start` to `end` of the screen's line y (SGR mouse reports, 1-based)."""
        tui.type(f"\x1b[<0;{start + 1};{y + 1}M")
        for x in range(start, end, 1 if end > start else -1):
            tui.type(f"\x1b[<32;{x + 1};{y + 1}M")
        tui.type(f"\x1b[<32;{end + 1};{y + 1}M\x1b[<0;{end + 1};{y + 1}m")

    def test_dragging_a_border_in_the_header_resizes_the_column(self):
        tui = self.run_tui(self.temp_file("drag.csv", "a,b\nabcdefghijklmnop,SEEN\nq,r\n"))
        tui.wait_text("│ abcdefghijklmnop │ SEEN")
        border = tui.line(1).index("│", 4)
        self.drag(tui, border, border - 8)
        tui.wait_text("│ abcdefg… │ SEEN")
        self.drag(tui, border - 8, border + 5)
        tui.wait_text("│ abcdefghijklmnop      │ SEEN")
        self.assertIn("R1C1", status(tui))  # the cursor stays
        self.drag(tui, border + 5, 0)  # past the column's own left edge
        tui.wait_text("│ … │ SEEN")

    def test_dragging_a_border_of_the_rows_selects_cells(self):
        tui = self.run_tui(self.temp_file("drag.csv", "a,b\nabcdefghijklmnop,SEEN\nq,r\n"))
        tui.wait_text("│ abcdefghijklmnop │ SEEN")
        border = tui.line(1).index("│", 4)
        self.drag(tui, border, border + 3, y=1)
        tui.wait_for(lambda _: "(1×2)" in status(tui), what="the selection")
        self.assertIn("│ abcdefghijklmnop │ SEEN", tui.text())

    def test_dragging_a_border_does_not_scroll_to_the_cursor(self):
        path = self.temp_file("scroll.csv", "a,b,c\n" + ",".join(ch * 36 for ch in "xyz") + "\n1,2,3\n")
        tui = self.run_tui(path)
        tui.wait_text("z" * 36)
        tui.send("$")
        tui.wait_for(lambda _: "R1C3" in status(tui), what="the cursor in the last column")
        border = tui.line(1).index("│", 4)
        self.drag(tui, border, border + 20)
        tui.wait_text("│ " + "x" * 36 + " " * 21 + "│ y")


class ChartNarrowingTest(TuiTestCase):
    def test_text_histogram_selects_a_bar_after_the_first(self):
        path = self.temp_file("kinds.csv", "kind\na\na\na\nb\n")
        tui = self.run_tui(path)
        tui.wait_text("4 rows")
        tui.send("B")
        tui.wait_text("75%")
        tui.send("down", "enter", "esc")
        tui.wait_text("1 row of 4")

    def test_chart_only_filter_can_be_cleared_without_adding_a_condition(self):
        path = self.temp_file("numbers.csv", "value\n1\n2\n3\n4\n")
        tui = self.run_tui(path)
        tui.wait_text("4 rows")  # "value" is taken as the header
        tui.send("B")
        tui.wait_text("4 numbers")
        tui.send("enter")
        tui.wait_text("1 number")
        tui.send("esc")
        tui.wait_for(lambda text: "Histogram:" not in text)
        tui.send("f")
        tui.wait_text("Additional narrowing:")
        self.assertNotIn("contains", tui.text())
        tui.send("\x18", "enter")
        tui.wait_text("4 rows × 1 cols")
        self.assertNotIn("filter:", status(tui))

    def test_chart_narrowing_keeps_or_and_can_be_cleared_separately(self):
        path = self.temp_file("numbers.csv", "value\n1\n2\n3\n4\n")
        tui = self.run_tui(path)
        tui.wait_text("4 rows")  # "value" is taken as the header
        tui.send("f")
        tui.wait_text("Ctrl+N: add")
        tui.send("1", "ctrl+n", "3", "up", "up", " ", "down", "enter")
        tui.wait_text("2 rows of 4")
        tui.send("B")
        tui.wait_text("2 numbers")
        tui.send("enter")
        tui.wait_text("1 number")
        tui.send("esc")
        tui.wait_for(lambda text: "Histogram:" not in text)
        tui.send("f")
        tui.wait_text("Additional narrowing:")
        tui.wait_text("Match: any condition (OR)")
        tui.send("\x18", "enter")  # Ctrl+X clears only chart narrowing
        tui.wait_text("2 rows of 4")
        self.assertNotIn("Additional narrowing:", tui.text())

    def test_histogram_stacked_by_a_column_filters_to_a_part(self):
        path = self.temp_file("kinds.csv", "value,kind\n1,a\n1,b\n2,a\n2,a\n")
        tui = self.run_tui(path)
        tui.wait_text("4 rows")
        tui.send("B")
        tui.wait_text("4 numbers")
        tui.send("g")  # the next column, as the histogram's own is skipped
        tui.wait_text("Histogram: value  by kind")
        tui.wait_text("■ a 1")  # the first bar: one "a" and one "b"
        tui.wait_text("■ b 1")
        tui.send("tab", "tab")
        tui.wait_text("b: 1 row (50% of the bin)")
        tui.send("enter")
        tui.wait_text("1 number")
        tui.send("esc")
        tui.wait_text("1 row of 4")
        tui.send("B", "g", "g")  # by kind, then by none
        tui.wait_for(lambda text: "Histogram: value" in text and "by kind" not in text)

    def test_density_coloured_by_a_column_filters_to_a_colour(self):
        path = self.temp_file("points.csv", "x,y,kind\n1,1,a\n1,1,b\n1,1,a\n5,5,b\n")
        tui = self.run_tui(path)
        tui.wait_text("4 rows")
        tui.send("v", "l", "M")  # x and y selected
        tui.wait_text("Density: x × y")
        tui.send("c")  # the next column not plotted
        tui.wait_text("Density: x × y  by kind")
        tui.wait_text("■ a 2")
        tui.wait_text("■ b 2")
        tui.wait_text("3 rows")  # the densest cell is chosen
        tui.send("tab")
        tui.wait_text("a 2 of 3")
        tui.send("enter")
        tui.wait_text("2 rows plotted")
        tui.send("esc")
        tui.wait_text("2 rows of 4")

    def test_clicks_on_a_chart_do_not_reach_the_sheet_under_it(self):
        path = self.temp_file("numbers.csv", "value,other\n1,a\n2,b\n3,c\n4,d\n")
        tui = self.run_tui(path)
        tui.wait_text("4 rows")
        tui.send("I")
        tui.wait_text("EDIT")
        # Where the cell R3C2 ("c") is drawn.
        lines = tui.text().splitlines()
        y = next(i for i, line in enumerate(lines) if re.match(r"\s*3 │", line))
        x = lines[y].index(" c ") + 1
        tui.send("B")
        tui.wait_text("4 numbers")
        # A double click there (SGR mouse reports, 1-based).
        for _ in range(2):
            tui.type(f"\x1b[<0;{x + 1};{y + 1}M\x1b[<0;{x + 1};{y + 1}m")
        tui.send("esc")
        tui.wait_for(lambda text: "Histogram:" not in text)
        self.assertIn("R1C1", status(tui))
        self.assertNotIn("Edit R", tui.text())


class HiddenColumnsTest(TuiTestCase):
    def test_histogram_columns_skip_hidden_ones(self):
        tui = self.run_tui(self.demo("normal.csv"))
        tui.wait_text("54 rows")  # ID, Name, Email, ...
        tui.send("l", "x")  # hides Name
        tui.wait_text("1 hidden")
        tui.send("0", "B")
        tui.wait_text("Histogram: ID")
        tui.send("l")
        tui.wait_text("Histogram: Email")
        tui.send("h")
        tui.wait_text("Histogram: ID")

    def test_density_columns_skip_hidden_ones(self):
        tui = self.run_tui(self.demo("normal.parquet"))
        tui.wait_text("54 rows")
        tui.send("l", "l", "l", "l", "x")  # hides City, after Age
        tui.wait_text("1 hidden")
        tui.send("0", "M")
        tui.wait_text("Density: Age × ID")
        tui.send("x")
        tui.wait_text("Box plot: Department × ID")
        tui.send("X")
        tui.wait_text("Density: Age × ID")


class StaleDialogTest(TuiTestCase):
    def test_a_group_by_result_closes_the_filter_dialog_of_the_other_sheet(self):
        # Enough rows that the grouping is still running when f is pressed.
        rows = 300000
        path = self.temp_file("t.csv", "kind,row\n" + "".join(f"k{i % 10},{i}\n" for i in range(rows)))
        tui = self.run_tui(path)
        tui.wait_text("rows × 2 cols")
        tui.send("A")
        tui.wait_text("Group By")
        # Enter and f in one write, so that f opens the filter dialog before
        # the result can come. The dialog is not waited for: a fast grouping
        # closes it before the screen is read.
        tui.type("\rf")
        # The result's sheet is shown: the filter was for the file's sheet.
        tui.wait_text("groups in the sheet")
        self.assertNotIn("Match: all conditions", tui.text())


class AnalysisCodeTest(TuiTestCase):
    def test_histogram_code_is_written_in_the_language_chosen(self):
        path = self.temp_file("kinds.csv", "value,kind\n1,a\n2,b\n3,a\n")
        tui = self.run_tui(path)
        tui.wait_text("3 rows")
        tui.send("f")
        tui.wait_text("Ctrl+N: add")
        tui.send("1", "enter")  # value contains 1
        tui.wait_text("1 row of 3")
        tui.send("B")
        tui.wait_text("Histogram: value")
        tui.send("K")
        tui.wait_text("kinds-histogram.R")
        tui.send("tab")  # polars
        tui.wait_text("kinds-histogram-polars.py")
        tui.send("enter")
        target = os.path.join(os.path.dirname(path), "kinds-histogram-polars.py")
        tui.wait_for(lambda text: "Wrote kinds" in text and os.path.exists(target), what="the code written")
        with open(target, encoding="utf-8") as file:
            code = file.read()
        self.assertIn("pl.read_csv(path", code)
        self.assertIn('pl.col("value").cast(pl.String).str.to_lowercase().str.contains("1", literal=True)', code)
        self.assertIn('ggplot(df, aes(x="value"))', code)
        # Back on the sheet: the view itself, in R.
        tui.send("esc")
        tui.wait_for(lambda text: "Histogram:" not in text)
        tui.send("K")
        tui.wait_text("kinds-view-polars.py")
        tui.send("tab", "tab")
        tui.wait_text("kinds-view.R")
        tui.send("enter")
        target = os.path.join(os.path.dirname(path), "kinds-view.R")
        tui.wait_for(lambda text: os.path.exists(target), what="the code written")
        with open(target, encoding="utf-8") as file:
            self.assertIn("df <- read_csv(path)", file.read())

    def test_sql_results_have_no_code(self):
        tui = self.run_tui(self.demo("normal.parquet"))
        tui.wait_text("54 rows")
        tui.send(":")
        tui.wait_text("Enter: run")
        tui.type("SELECT * FROM normal WHERE Age < 30")
        tui.send("enter")
        tui.wait_text("13 rows × 9 cols")
        tui.send("K")
        tui.wait_text("No code for SQL results")


class SqlResultTest(TuiTestCase):
    def run_sql(self, tui, sql):
        tui.send(":")
        tui.wait_text("Enter: run")
        tui.type(sql)
        tui.send("enter")
        tui.wait_text('The result is shown in the sheet "SQL Resul')

    def test_a_new_result_after_a_reopen_has_a_view_of_its_own(self):
        tui = self.run_tui(self.demo("normal.parquet"))
        tui.wait_text("54 rows")
        self.run_sql(tui, "SELECT * FROM normal WHERE Age < 30")
        tui.wait_text("13 rows × 9 cols")
        tui.send("=")  # ID = 13
        tui.wait_text('filter: ID = "13"')
        # Reopened on the file's sheet: the result's view waits to be restored.
        tui.send("]")
        tui.wait_text("54 rows × 9 cols")
        tui.send("r")
        tui.wait_text("Reverted")
        self.run_sql(tui, "SELECT * FROM normal WHERE Age >= 30")
        text = tui.wait_text("40 rows × 9 cols")
        self.assertNotIn("filter:", status(tui), text)

    def test_a_result_goes_before_the_group_by_sheet(self):
        tui = self.run_tui(self.demo("normal.parquet"))
        tui.wait_text("54 rows")
        tui.send("l", "l", "l", "l", "A")  # City, chosen at first
        tui.wait_text("Enter: group")
        tui.send("enter")
        tui.wait_text('12 groups in the sheet "Group By"')
        self.run_sql(tui, "SELECT 1 AS one")
        tui.wait_text("1 row × 1 cols")
        self.assertEqual(tui.line(0), " normal.parquet │ SQL Result │ Group By │")
        # The Group By sheet keeps its rows.
        tui.send("]")
        tui.wait_text("12 rows × 2 cols")
        self.assertIn("Fukuoka", tui.text())

        # Reopened on the Group By sheet: the query runs again and its result
        # is inserted before it, while the Group By stays shown.
        tui.send("r")
        tui.wait_text("Reverted")
        tui.wait_for(lambda text: text.splitlines()[0] == " normal.parquet │ SQL Result │ Group By │",
                     what="the sheets of the query and the Group By")
        tui.settle()
        self.assertIn("normal.parquet │ Group By │", status(tui))
        self.assertIn("12 rows × 2 cols", status(tui))
        tui.send("[")
        tui.wait_text("normal.parquet │ SQL Result │ R")
        self.assertIn("1 row × 1 cols", status(tui))


class EditingTest(TuiTestCase):
    def edit_first_value(self, tui, value):
        tui.send("I")
        tui.wait_text("EDIT")
        tui.send("j", "i")
        tui.wait_text("Edit R2C1")
        tui.send("ctrl+u")
        tui.type(value)
        tui.send("enter")
        tui.wait_text("*t.csv")

    def test_edits_are_saved(self):
        path = self.temp_file("t.csv", "a,b\n1,x\n2,y\n")
        tui = self.run_tui(path, "--header", "no")
        tui.wait_text("3 rows")
        self.edit_first_value(tui, "42")
        tui.send("ctrl+s")
        tui.wait_text("Saved t.csv")
        with open(path, encoding="utf-8", newline="") as saved:
            self.assertEqual(saved.read(), "a,b\n42,x\n2,y\n")
        # Reopened after saving, still in edit mode.
        self.assertIn(" EDIT  t.csv │", status(tui))
        self.assertIn("42", tui.text())

    def test_declining_reload_preserves_unsaved_edits(self):
        path = self.temp_file("t.csv", "a,b\n1,x\n2,y\n")
        tui = self.run_tui(path, "--header", "no")
        tui.wait_text("3 rows")
        self.edit_first_value(tui, "42")
        tui.send("r")
        tui.wait_text("Discard the unsaved changes?")
        tui.send("n")
        tui.wait_text("Canceled")
        self.assertIn("*t.csv", status(tui))
        self.assertIn("42", tui.text())
        tui.send("ctrl+s")
        tui.wait_text("Saved t.csv")
        with open(path, encoding="utf-8", newline="") as saved:
            self.assertEqual(saved.read(), "a,b\n42,x\n2,y\n")

    def test_a_change_on_disk_keeps_the_cell_being_typed(self):
        path = self.temp_file("t.csv", "a,b\n1,x\n2,y\n")
        tui = self.run_tui(path, "--header", "no")
        tui.wait_text("3 rows")
        tui.send("I")
        tui.wait_text("EDIT")
        tui.send("j", "i")
        tui.wait_text("Edit R2C1")
        # Auto Revert must not reopen the file under the prompt: the keys
        # typed next would run as commands.
        with open(path, "w", encoding="utf-8", newline="") as out:
            out.write("a,b\n1,x\n2,y\n3,z\n")
        tui.send("ctrl+u")
        tui.type("42")
        tui.send("enter")
        tui.wait_text("*t.csv")
        tui.wait_text("(changed on disk)")
        self.assertIn("42", tui.text())
        self.assertIn("3 rows", tui.text())

    def test_confirming_reload_discards_unsaved_edits(self):
        path = self.temp_file("t.csv", "a,b\n1,x\n2,y\n")
        tui = self.run_tui(path, "--header", "no")
        tui.wait_text("3 rows")
        self.edit_first_value(tui, "42")
        tui.send("r")
        tui.wait_text("Discard the unsaved changes?")
        tui.send("y")
        tui.wait_for(lambda text: "*t.csv" not in status(tui) and "42" not in text)
        self.assertIn("t.csv", status(tui))
        with open(path, encoding="utf-8", newline="") as saved:
            self.assertEqual(saved.read(), "a,b\n1,x\n2,y\n")

    def test_a_conversion_does_not_open_over_unsaved_edits(self):
        path = self.temp_file("t.csv", "a,b\n1,x\n2,y\n")
        tui = self.run_tui(path, "--header", "no")
        tui.wait_text("3 rows")
        self.edit_first_value(tui, "42")
        tui.send("P")
        tui.wait_text("not opened")
        self.assertTrue(os.path.exists(os.path.join(self.temp, "t.parquet")))
        # The edits are still there, unsaved.
        self.assertIn("*t.csv", status(tui))
        self.assertIn("42", tui.text())
        tui.send("ctrl+s")
        tui.wait_text("Saved t.csv")
        with open(path, encoding="utf-8", newline="") as saved:
            self.assertEqual(saved.read(), "a,b\n42,x\n2,y\n")


    def test_text_options_on_excel_keep_unsaved_edits(self):
        path = os.path.join(self.temp, "t.xlsx")
        shutil.copyfile(self.demo("normal.xlsx"), path)
        tui = self.run_tui(path)
        tui.wait_text("54 rows")
        tui.send("I")
        tui.wait_text("EDIT")
        tui.send("j", "i")
        tui.wait_text("Edit R")
        tui.send("ctrl+u")
        tui.type("42")
        tui.send("enter")
        tui.wait_text("*t.xlsx")
        # Refused before asking whether to save or discard the edits.
        tui.send("E")
        tui.wait_text("Only text files have an encoding")
        tui.send("#")
        tui.wait_text("Only text files can skip lines")
        self.assertNotIn("Save them?", tui.text())
        self.assertIn("*t.xlsx", status(tui))

    def test_a_cell_is_not_edited_while_a_sort_is_pending(self):
        # Enough rows that the sort is still running when the next key comes.
        rows = 300000
        lines = "".join(f"{(i * 7919) % rows},{i}\n" for i in range(rows))
        path = self.temp_file("t.csv", "key,row\n" + lines)
        tui = self.run_tui(path)
        tui.wait_text("rows × 2 cols")
        tui.send("I")
        tui.wait_text("EDIT")
        tui.send("j")
        # The prompt would hold the cursor's view row, which the sort moves.
        tui.type("oi")
        tui.wait_text("Still sorting or filtering")
        self.assertNotIn("Edit R2C1", tui.text())
        tui.wait_for(lambda text: re.search(r"^\s+2 │\s+1 │", text, re.M), what="the sorted rows")
        tui.send("i")
        tui.wait_text("Edit R2C1")
        tui.send("esc")

class FollowTest(TuiTestCase):
    def test_appended_rows_are_shown(self):
        path = self.temp_file("log.csv", "time,level\n12:00,INFO\n")
        tui = self.run_tui(path, "--header", "no")
        tui.wait_text("2 rows")
        tui.send("T")
        tui.wait_text("follow")
        with open(path, "a", encoding="utf-8", newline="") as out:
            out.write("12:01,WARN\n12:02,ERROR\n")
        tui.wait_text("4 rows")
        self.assertIn("ERROR", tui.text())


class MemoryCheckpointTest(TuiTestCase):
    def large_csv(self):
        # A real 128 MiB file, not a sparse file. Long fields keep the test's
        # row/cell overhead small. Initial viewport prefetch stays below 100 MiB.
        path = os.path.join(self.temp, "checkpoint.csv")
        row = b"1,needle" + b"x" * 8183 + b"\n"
        with open(path, "wb") as out:
            for _ in range(128):
                out.write(row * 128)
        self.assertGreater(os.path.getsize(path), 100 * 1024 * 1024)
        return path

    def checkpoint_with_prompt(self, prompt_key, prompt_name, prompt_label):
        path = self.large_csv()
        log = os.path.join(self.temp, "checkpoint.log")
        tui = self.run_tui(path, "--verbose", "--log", log)
        tui.wait_text("checkpoint.csv")
        tui.send("/")
        tui.wait_text("Enter: search")
        # One write: start a background scan, immediately open another prompt.
        # The log handshake proves overlap; a slow runner cannot silently pass
        # without reaching the intended state.
        tui.type("absent-token\r" + prompt_key)
        tui.wait_text(prompt_label)

        def deferred(_):
            if not os.path.exists(log):
                return False
            with open(log, encoding="utf-8") as source:
                return "Memory checkpoint: prompt=" + prompt_name in source.read()

        tui.wait_for(deferred, timeout=90, what="checkpoint during " + prompt_name)
        self.assertIn(prompt_label, tui.text())
        self.assertNotIn("Continue reading?", status(tui))
        return tui

    def test_search_keeps_n_y_and_enter_then_continues(self):
        tui = self.checkpoint_with_prompt("/", "search", "Enter: search")
        tui.type("ny")
        tui.wait_text("/ny")
        tui.send("backspace")
        tui.wait_for(lambda _: status(tui).startswith("/n "), what="backspace in search")
        tui.send("ctrl+u")
        tui.type("needle")
        tui.send("enter")
        tui.wait_text("Continue reading? (y/n)")
        tui.send("y")
        tui.wait_gone("Continue reading?")
        tui.wait_text("16384 rows × 2 cols", timeout=90)
        self.assertNotIn("Reading stopped", tui.text())
        tui.send("q")
        self.assertEqual(tui.wait_exit(), 0)

    def test_export_keeps_n_y_and_escape_then_stops(self):
        tui = self.checkpoint_with_prompt("w", "export", "Export to:")
        target = os.path.join(self.temp, "ny.csv")
        tui.send("ctrl+u")
        tui.type(target)
        tui.wait_text("ny.csv")
        self.assertIn("Export to:", status(tui))
        tui.send("esc")
        tui.wait_text("Continue reading? (y/n)")
        tui.send("n")
        tui.wait_text("Reading stopped")
        tui.wait_text("(partly read)")
        self.assertNotIn("16384 rows", status(tui))
        self.assertFalse(os.path.exists(target))
        tui.send("q")
        self.assertEqual(tui.wait_exit(), 0)

    def test_goto_keeps_numeric_input_and_escape(self):
        tui = self.checkpoint_with_prompt("\x07", "goto", "Go to:")
        tui.type("123")
        tui.wait_text("Go to: 123")
        tui.send("esc")
        tui.wait_text("Continue reading? (y/n)")
        tui.send("y")
        tui.wait_gone("Continue reading?")
        tui.wait_text("16384 rows × 2 cols", timeout=90)
        tui.send("q")
        self.assertEqual(tui.wait_exit(), 0)

    def test_search_keeps_bracketed_paste_while_checkpoint_waits(self):
        tui = self.checkpoint_with_prompt("/", "search", "Enter: search")
        # n/y stay text, and a pasted newline must not submit the prompt.
        tui.paste("ny\nneedle")
        tui.wait_text("/ny needle")
        self.assertIn("Enter: search", status(tui))
        self.assertNotIn("Continue reading?", status(tui))
        tui.send("esc")
        tui.wait_text("Continue reading? (y/n)")
        tui.send("y")
        tui.wait_text("16384 rows × 2 cols", timeout=90)
        tui.send("q")
        self.assertEqual(tui.wait_exit(), 0)


def main():
    global TABLESKIM, DEMO_DATA
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument("--tableskim", required=True)
    parser.add_argument("--demo-data", required=True)
    args, rest = parser.parse_known_args()
    TABLESKIM = os.path.abspath(args.tableskim)
    DEMO_DATA = os.path.abspath(args.demo_data)
    unittest.main(argv=[sys.argv[0], *rest], verbosity=2)


if __name__ == "__main__":
    main()
