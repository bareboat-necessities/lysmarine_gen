import json
import sys
from html.parser import HTMLParser
from urllib.parse import unquote, urljoin, urlsplit


class CategoryNavigation(HTMLParser):
    def __init__(self, page_url):
        super().__init__()
        self.page_url = page_url
        self.discussions_path = urlsplit(page_url).path.rstrip("/")
        self.category_path = self.discussions_path + "/categories/"
        self.in_nav = False
        self.nav_complete = False
        self.has_all_discussions = False
        self.slugs = set()
        self.sections = []
        self.section = None
        self.item_depth = 0
        self.label_depth = 0
        self.label_parts = []

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == "nav":
            if self.in_nav:
                raise ValueError("Unexpected nested navigation")
            if attrs.get("aria-label") == "Categories":
                if self.nav_complete:
                    raise ValueError("Multiple category navigation menus")
                self.in_nav = True
            return
        if not self.in_nav:
            return

        classes = (attrs.get("class") or "").split()
        if tag == "li":
            self.item_depth += 1
            event = attrs.get("data-analytics-event") or ""
            if "discussion_section" in event and json.loads(event).get("category") == "discussion_section":
                if self.item_depth != 1:
                    raise ValueError("Unexpected nested discussion section")
                self.section = {"name": "", "categorySlugs": []}
            elif "ActionList-item--hasSubItem" in classes:
                raise ValueError("Unrecognized category navigation group")
        elif tag == "span" and self.section is not None:
            if self.label_depth:
                self.label_depth += 1
            elif self.item_depth == 1 and "ActionList-item-label" in classes:
                self.label_parts = []
                self.label_depth = 1
        elif tag == "a" and attrs.get("href"):
            target = urlsplit(urljoin(self.page_url, attrs["href"]))
            if target.scheme != "https" or target.netloc != "github.com":
                return
            if target.path.rstrip("/") == self.discussions_path:
                self.has_all_discussions = True
            elif target.path.startswith(self.category_path):
                self.add_category(unquote(target.path[len(self.category_path):].rstrip("/")))

    def add_category(self, slug):
        expected_depth = 2 if self.section is not None else 1
        if self.item_depth != expected_depth or not slug or "/" in slug or slug in self.slugs:
            raise ValueError("Unexpected category link in navigation")
        self.slugs.add(slug)
        if self.section is not None:
            self.section["categorySlugs"].append(slug)

    def handle_data(self, data):
        if self.label_depth:
            self.label_parts.append(data)

    def handle_endtag(self, tag):
        if not self.in_nav:
            return
        if tag == "span" and self.label_depth:
            self.label_depth -= 1
            if not self.label_depth:
                self.section["name"] = " ".join("".join(self.label_parts).split())
        elif tag == "li":
            if self.item_depth < 1:
                raise ValueError("Unexpected close of a category navigation item")
            if self.item_depth == 1 and self.section is not None:
                if not self.section["name"] or self.label_depth:
                    raise ValueError("Missing discussion section name")
                self.sections.append(self.section)
                self.section = None
            self.item_depth -= 1
        elif tag == "nav":
            if self.item_depth:
                raise ValueError("Incomplete category navigation")
            self.in_nav = False
            self.nav_complete = True


def main():
    data = json.load(sys.stdin)
    parser = CategoryNavigation(data["pageUrl"])
    parser.feed(data["html"])
    parser.close()
    if not parser.nav_complete or not parser.has_all_discussions:
        raise ValueError("The GitHub categories menu is missing or incomplete")
    if parser.slugs != set(data["categorySlugs"]):
        raise ValueError("GitHub's visible categories differ from the GraphQL categories")
    print(json.dumps(parser.sections, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except ValueError as error:
        sys.exit(str(error))
