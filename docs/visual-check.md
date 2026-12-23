You look at frames from a phone screen recording. A shopper walks through ClickMoji, a web application for shopping lists. The interface language is Russian.

The {{count}} attached pictures are the frames in the order of time. They were taken where the picture changed, so short states are among them. The number of a frame is its place in this order:

{{frames}}

## What the shopper does and what has to happen

- Frames {{register}}: registration. The shopper opens the registration from the home page and fills in the form. The sign-in follows at once; there is no letter.
- Frames {{list}}: the list. The shopper creates the list «Ужин на пятницу». It appears among the lists and opens empty.
- Frames {{products}}: the products. The shopper adds milk, cheese, a banana and an apple in the variant «Зелёное» from the categories. The list then holds four products.
- Frames {{shop}}: the shopping. The shopper opens the list, marks all four products as bought and reloads the page. The marks are still there.
- Frames {{complete}}: the end of the shopping. The shopper presses «Завершить покупку», and the purchase goes to the history.
- Frames {{history}}: the history. The shopper opens it, reloads the page and opens the purchase. It holds four products.

## What is intended

- A smooth change of colour is intended. A frame in the middle of such a change is not a defect.
- The second line of a product name is in another language.
- The e-mail address, the name of the shopper and the catalogue are test data.

## Your task

Find everything on these frames that is wrong for the shopper. Compare the frames with each other: what was done before, and what the screen says now.

- Report only what a frame shows. Do not guess about the code or about what happened between the frames.
- One finding is one defect. Name its repetitions on other frames in the same finding.
- A false finding is expensive. Say with `confidence` how sure you are: `high` or `low`.
- `kind` is `defect` for something wrong and `taste` for a suggestion.
- An empty list is a good answer when nothing is wrong.
- Use no tools and read no files.

Answer in Russian, with this JSON and nothing around it:

{"findings":[{"frames":[1],"what":"what the frame shows","why":"why it is wrong for the shopper","kind":"defect","confidence":"high"}]}

## Reference: the screen map of the application

{{screen-map}}
