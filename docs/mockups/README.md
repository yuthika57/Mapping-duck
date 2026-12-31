# Mock-ups

Static, clickable HTML mock-up of Mapping Duck, with sample data and no
backend or AI running: [`html/index.html`](html/index.html). Open it in a
browser (it needs JavaScript). It is kept separate from the real frontend
code.

The sample course is "Intro to Systems", topic **Caching**. The screens, in
workflow order:

| # | Screen | What it shows |
|---|---|---|
| 1 | Upload | Syllabus, slides and notes added; "Build my map" |
| 2 | Reference map | Graph / Outline switch with shared source selection, nested outline branch control, and separate topic checkboxes; dashed nodes explicitly say Check this |
| 3 | Explain | The student types an explanation from memory |
| 4 | Duck follow-up | One question when the explanation is vague (LRU "oldest by added or by used?") |
| 5 | Compare overlay | Green / red / gray flags with cited passages, a "claim we could not check" note, and a contradiction between notes and slides |
| 6 | Fix | Source passage plus a quick check on one red or gray node |
| 7 | Duck's notebook | Saved weak topics across sessions, weak topic review, re-upload |

The page is a saved, self-contained bundle. Its fonts come from Google Fonts
under the SIL Open Font License (see the comment at the top of the file).

The reference-map Graph / Outline interaction was updated on November 29
before implementing the real viewer. It remains explicitly labeled sample data.
Its later Compare, Fix, and Notebook screens illustrate planned behavior;
they do not claim those backend integrations are available.
