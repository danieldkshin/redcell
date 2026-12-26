# Challenge tab layout (Herdr Redcell workspace)

Canonical per-challenge tab layout (set by Daniel, 2026-12-25):

```
row 1:  captain        | specialist-1
row 2:  scribe         | specialist-2
row 3:  broker/log     | (small leftover shell ok)
```

- One tab per challenge in the Herdr **Redcell** space, named with the official challenge title
  (e.g. `Santa's House`, `The Warehouse of Lore`).
- Each tab holds the run's 5 panes: broker-log + captain + 2 specialists + scribe.
- Layout is persisted by the Herdr app per tab (app state), so once shaped it persists
  for the session and future sessions as long as the tab/pane ids survive.

## Building the layout for a fresh tab

Start: 5 panes created by repeated `pane.split direction=down` (a single vertical stack).
Then:
1. `tab.select` the tab (pane ops require the tab on screen).
2. `pane.split direction=right pane=<captain pane>` -> new right pane.
3. `pane.swap pane=<new> target=<specialist-1 pane>` -> row1 = captain | specialist-1.
4. `pane.split direction=right pane=<scribe pane>` -> new right pane.
5. `pane.swap pane=<new2> target=<specialist-2 pane>` -> row2 = scribe | specialist-2.
6. Close any leftover empty shells (`pane.close`).

`herdr-app` commands used: `tab.select`, `pane.split {direction,pane}`,
`pane.swap {pane,target}`, `pane.close {pane}`, `ls` (jq for panes/terminals).
Pane geometry is not exposed as a tree by `herdr-app ls`; identify panes by their terminal's
app (`pi` = role, other = broker) and role order.
