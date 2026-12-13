# User story: app navigation

## Goal

The app has one navigation shell that works on every screen size.
A ribbon switches the area. A menu moves within the area.
A content bar shows the page name and its actions.
On a phone the same parts become two screens.

Wireframes: [`docs/wireframes/app-navigation.html`](../wireframes/app-navigation.html) (all images are in `docs/wireframes/`).

## The parts

| Part | What it is |
|---|---|
| Ribbon | Narrow strip on the left. Logo, a divider under the logo, area icons, gear (Settings) at the bottom. |
| Area menu | Next to the ribbon. Lists the pages of the selected area. Can collapse to icons. |
| Content bar | Top of the content. Page name left, page actions right. |
| Content | The page itself. |

---

## 1. Switch area

As a user I want to switch area with the ribbon so that I reach any area in one click.

- The ribbon shows one icon per area. It has no text.
- Hovering an icon shows the area name as a tooltip.
- The selected area has a grey icon background.
- Clicking an icon shows that area's menu and content.

Image: [states-1.png](../wireframes/states-1.png), [states-2.png](../wireframes/states-2.png) (S6 shows the tooltip)

## 2. Move within an area

As a user I want an area menu so that I can go to the pages of the area I am in.

- The menu shows the area name on top and its pages below, each with an icon and a label.
- The current page is highlighted.
- Clicking a page changes the content and the page name in the content bar.

Image: [states-1.png](../wireframes/states-1.png)

## 3. Collapse the menu

As a user I want to collapse the menu to icons so that the content gets more room.

- A button next to the area name collapses the menu.
- A collapsed menu shows only the page icons.
- The same button position expands it again.
- The content and the content bar grow into the freed space.

Image: [states-1.png](../wireframes/states-1.png) (S1), [states-2.png](../wireframes/states-2.png) (S2 collapsed)

## 4. Open Settings

As a user I want a gear at the bottom of the ribbon so that I can open Settings like any other area.

- The gear sits at the bottom of the ribbon.
- Clicking it shows the Settings menu and content. General, Security, Advanced and About are examples only.
- The gear has the grey background while Settings is open.
- The menu collapses like in any other area.

Image: [states-1.png](../wireframes/states-1.png) (S4), [states-2.png](../wireframes/states-2.png) (S5)

## 5. Use page actions

As a user I want the page actions in the content bar so that I always know what I can do on this page.

- The content bar is on every page: page name left, actions right.
- A page without actions shows the name only.
- Actions that do not fit are behind a "More" button.
- "More" opens a dropdown under the button. A click outside closes it.
- With less room (menu expanded, narrow screen) more actions move behind "More".

Image: [content-bar-desktop.png](../wireframes/content-bar-desktop.png), [content-bar-tablet.png](../wireframes/content-bar-tablet.png)

## 6. Use it on a tablet

As a user on a tablet I want the menu to start collapsed so that the content has room, and still be able to open it.

- Upright tablet (under about 1024px): the menu starts collapsed to icons.
- The expand button opens the menu.
- Landscape tablet and desktop show the menu expanded.
- Menu expanded: actions that do not fit go behind "More".
- Menu collapsed: more actions fit.

Image: [devices-tablet-portrait.png](../wireframes/devices-tablet-portrait.png), [devices-tablet-landscape.png](../wireframes/devices-tablet-landscape.png), [responsive-overview.png](../wireframes/responsive-overview.png), [states-2.png](../wireframes/states-2.png) (S7 narrow window)

## 7. Use it on a phone: menu, content, back

As a user on a phone I want the menu and the content on separate screens so that each one is easy to use.

- Screen 1 shows the ribbon and the area menu. There is no content bar.
- Tapping a menu item opens the content full screen.
- The content bar has a back button, the page name, and a menu button.
- Back returns to screen 1.
- A ribbon icon switches the area; the gear opens Settings.

Image: [phone.png](../wireframes/phone.png)

## 8. Use page actions on a phone

As a user on a phone I want the page actions behind one button so that the small bar stays clear.

- The menu button on the right opens a dropdown with the actions.
- Tapping outside the dropdown closes it.
- A page may keep one main action visible as an icon next to the menu button.
- A page with no actions has no menu button.
- A long page name is cut with an ellipsis.

Image: [content-bar-phone.png](../wireframes/content-bar-phone.png)

## 9. Use it on a very wide screen

As a user on a 4K screen I want the shell to fill the screen so that the navigation stays the same as on a smaller screen.

- The ribbon and menu are the same width as on 1080p.
- The content bar and content area span the rest of the width.
- Each page decides its own content width. The shell does not limit it.

Image: [devices-desktop.png](../wireframes/devices-desktop.png), [devices-1080p.png](../wireframes/devices-1080p.png)

---

## Not decided yet

- Visual design (Apple liquid glass is the inspiration; still open). The wireframes are layout only.
- The real list of areas and their icons.
- The real list of settings sections.
- Exact breakpoint widths. The wireframes only suggest them: under 600px phone, 600 to 1023px menu collapsed, 1024px and up menu expanded.
