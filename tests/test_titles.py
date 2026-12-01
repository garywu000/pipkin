import unittest

from server import clean_title, plain_title


class TitleTest(unittest.TestCase):
    def test_model_titles_are_cleaned_or_rejected(self):
        self.assertEqual(clean_title('"study session page from brief."'), "Study session page from brief")
        self.assertEqual(clean_title("  Heat pump\nefficiency  "), "Heat pump efficiency")
        self.assertEqual(clean_title("**Word agenda for Thursday**"), "Word agenda for Thursday")
        for bad in ["", "x", None, 42, "{\"title\": 1}", "one two three four five six seven eight nine", "a" * 80]:
            with self.subTest(bad=bad):
                self.assertIsNone(clean_title(bad))

    def test_plain_text_fallback(self):
        # Inkling answers JSON-constrained title requests with a placeholder, so plain text is the fallback.
        self.assertIsNone(clean_title("..."))
        self.assertIsNone(plain_title('{"title":"..."}'))
        self.assertEqual(plain_title("Fix tracker tests and add longest_streak"), "Fix tracker tests and add longest_streak")
        self.assertEqual(plain_title("Title: Budget app review\nMore text"), "Budget app review")
        self.assertEqual(plain_title("<think>planning</think>\nHeat pump basics"), "Heat pump basics")
        self.assertEqual(plain_title('{"title": "Study tracker fixes"}'), "Study tracker fixes")


if __name__ == "__main__":
    unittest.main()
