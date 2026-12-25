# UX Flows

## First-time user

1. Landing page
2. Open the public catalog from `Каталог товаров`
3. Browse categories and products without signing in
4. Register or sign in when adding products to a list, using favorites, history, import, or AI creation
5. Default lists are created automatically after registration

## Guest

1. "Start" on the landing page opens the catalogue with one list and without a registration
2. Choose products, shop, press "Complete purchase". The list becomes empty, the screen says that the purchase
   is finished, and the next purchase starts in the same list
3. A new list, a star, the history and the favourites open the offer of an account; an empty search says that
   own products need one. The import and the creation of products are not shown
4. "Create account" keeps the list, the notes and the completed purchases and returns to the same screen, also
   through Google and through the confirmation letter. The pressed function is not repeated by itself
5. `/login` warns that the guest list does not move to another account

## Add items

1. Sign in
2. Open categories
3. Select products from emoji grid
4. Add to list

## Public catalog browsing

1. Open the landing page
2. Tap `Каталог товаров`
3. Browse categories and product cards without a login redirect
4. Selecting a product shows a sign-in call to action before list mutation

## Search and quick add

1. Sign in
2. Open a non-empty list
3. Enter search term
4. Select suggestion
5. Item is added to the current active list and the list query is refreshed

## Shopping mode

1. Sign in
2. Open list in store
3. Toggle purchased state
4. Optional notes per item

## Favorites

1. Sign in
2. Open favorites
3. Tap to add to list
4. Remove from favorites if needed

## Import from text, a photo or a screenshot

1. Sign in
2. Open import modal
3. Type or paste list text, or choose (or paste) a photo or a screenshot and the language on it.
   The picture is read on the device and is never sent; its text is added to the field. Reading can
   be stopped at any time, and a picture that cannot be read leaves the typed text as it was
4. Press "Check the lines" and see each line as a product and a note. Edit a row, take an existing
   card for it, leave it out or bring it back; for a recipe switch on "Ingredients only"
5. Press the import button. Until then nothing is written, and a cancel leaves everything as it was
6. Lines with an exact card are added at once; AI reads the rest and proposes new products
7. Choose a card or confirm a new product for each line that still waits

A family list has the same window, from the same two places: the empty list and the list screen. Before
anything is written the review names the list and the family, and before a product is created the window says
that it enters the catalogue of the family. The window belongs to one list and one membership: when the person
leaves the family or goes to another list, it closes with everything typed. A completed list has no import.

## Account

1. Open the account page: the avatar, the name, the email and a list of actions. No form is open
2. The avatar, or "Change avatar" in "Edit profile", opens twelve characters with a preview. Only Save
   changes the avatar; closing goes back to where the choice was opened, with the typed name kept.
   With a picture of Google or an own photo no character is chosen, and Save waits for a choice.
   "Choose your own photo" takes a JPEG, PNG or WebP of up to 10 MB, cuts the centred square on the
   device and shows it in the preview; nothing is sent before Save. A file that cannot be used gives
   the reason and leaves the choice as it was. There is no button to delete a photo: a character
   that is saved takes its place, and the photo is deleted.
   With the family lists on, a member of a family reads there that the family sees the name and the avatar
3. "Edit profile" changes the name; the email and the date of registration are shown only. The page
   and the header of a wide screen show the saved name at once
4. "Sign-in and password" changes the password and links Google. An account that signs in with
   Google only reads that it has no separate password. The answer of Google (linked or refused) is
   shown on the page after the return, nothing has to be opened
5. "Share ClickMoji" shows a QR code of the public address, drawn on the device, the system menu
   where the browser has one, and a copy button. The address never contains the open page or a list
6. "Delete account" asks for the password, or for a typed word when there is none. A member of a family is
   also asked about the family lists before anything is deleted. The cross,
   Cancel, Escape and a press outside send nothing and drop what was typed. The only administrator
   reads the reason instead of the button
7. A guest sees the own avatar without a way to change it, "Create account" and the sharing

Every action opens its own bottom sheet. An error stays in its sheet, a success is shown on the
page; both follow the language switch.

## Family

Behind the switch `FAMILY_LISTS_ENABLED`; while it is off nothing of this section is on the screens,
except that an old address of a family list says that the family lists are not available.

1. "My family" in the account opens the sheet: create a family, or join by the link of an invitation. A guest does
   not have the row
2. The organizer makes an invitation: a QR code, "Copy link" and "Revoke the invitation". It works for 24 hours and for one
   person
3. The link opens a page that says what the family will see. Opening it uses nothing up. A person without a session signs
   in or registers first; the invitation waits in the tab. "Join the family" joins
4. A member has "Personal / Family" above the lists. "New list" makes a draft that only its author sees; products come
   from the search in the list or from the categories, and go to that list. The address of the catalogue names it
   (`familyListId`). When it cannot be used (switched off, a guest, a former family, a completed list, a broken
   address), the catalogue says why and adds nothing; "Catalog" there leads to the ordinary one.
   A text or a photo can be imported into the list as well, see
   [Import from text](#import-from-text-a-photo-or-a-screenshot).
   What the search does not have can be created there: the form says that the product enters the catalogue of the
   family and that only its members see it, then the product goes to the list, and its creator may ask for a picture.
   A product of the family has a basket in its row of the search. It asks first: the product disappears for the whole
   family, and the lists keep its name without the picture. Any member can do this
5. "Publish for the family" asks who will buy. The whole family is chosen at first, so one more press publishes; the
   author can choose one member instead, also the own person. A family of one is not asked. The chosen buyer stands on
   the card and on the page of the list; it is not changed later. When that person has just left, the window stays,
   says so and chooses nobody. The list is shown to everybody in each case. Any member adds, notes, marks and removes; the page of the
   other follows within a few seconds
6. "Complete" says how much is bought and by whom, and asks. A completed list is read only and stays with the family.
   "Buy again" makes a new draft from it
7. Leaving and removing a member say what is lost and ask. The person loses the family lists at once, also on an open
   page. Deleting the account asks the same question; for the last member it names the end of the family
8. Two events make a notification in the app: a published list, for the chosen buyer or else for all others, and a completed
   one, for its author and the chosen buyer, with the count and who bought how many. Nobody is notified of an own
   action. The number of unread ones stands in the row "My family", beside the number of members, and the notifications are
   at the top of the sheet. One that was on the screen is read; when that cannot be saved it stays and is tried
   again. A read one stays for a day. A press opens its list
9. Under the members the sheet has the journal: who did what and when with the shared lists, the newest first, under
   "Today", "Yesterday" and dates in the time of the device. "Show earlier" adds a page. The names of products are in
   the language of the screen. A deleted product is an entry too. Members have their own picture or photo there; a person who left keeps the name and has a
   character, a deleted account has neither. After leaving, neither the journal nor the photos open

The personal lists, products, favorites and history of a person are never shown to the family.

## E2E smoke contract

1. Public catalog can be browsed without signing in
2. Add-to-list from public catalog shows a sign-in call to action
3. Authenticated smoke fixture can add products from search and category grid without local Postgres

## Admin: add product

1. Open admin panel
2. Create or edit a product
3. Optionally generate/upload emoji
