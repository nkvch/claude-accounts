-- Claude nudge banner: a persistent top-right card a chat raises to call you.
-- Loaded from ~/.hammerspoon/init.lua via dofile() (install.sh adds the line);
-- raised by nudge/claude-nudge. A click runs the card's
-- action (a shell command string, or an argv table run without a shell — the
-- user-browser notify hook passes one) or opens the chat that raised it, then
-- dismisses it. The ✕ only dismisses. A card may carry up to 4 answer buttons
-- (options) plus "Другое", which opens the chat like a click on the card. What the
-- user did is kept for claudeNudgeOutcome(key): chose:N, opened or dismissed.
--
-- While the screen is shared or recorded (nudge/claude-share-state says so) or the
-- quiet mode is on (ctrl+alt+cmd+Q), no card is drawn: it waits in a queue and,
-- when that ends, comes as one summary card (or as itself when it is alone). Cards
-- already on screen when it begins are taken down and queued the same way.
-- The queue logic is in nudge_queue.lua, next to this file.

claudeNudges = claudeNudges or {}

local Q = dofile((debug.getinfo(1, "S").source:match("^@(.*)/[^/]*$") or ".") .. "/nudge_queue.lua")
claudeNudgeQueue = Q.ensure(claudeNudgeQueue or Q.new())

-- The patched app (install.sh builds it); a bare `open` of a claude:// link would start the official one.
local CLAUDE_APP = os.getenv("HOME") .. "/Applications/Claude Accounts.app"

claudeNudgeTasks = claudeNudgeTasks or {}

local function openChat(session)
    local task
    task = hs.task.new("/usr/bin/open", function(code, _, stderr)
        claudeNudgeTasks[task] = nil
        if code ~= 0 then hs.alert.show("Не открылось: " .. (stderr or ""):sub(1, 160), 6) end
    end, { "-a", CLAUDE_APP, "claude://claude.ai/epitaxy/" .. session })
    if not task then return hs.alert.show("Не открылось: нет /usr/bin/open", 6) end
    claudeNudgeTasks[task] = true
    task:start()
end

-- Run a card's click command. Hammerspoon handled the click, so it may bring
-- Chrome forward even where macOS stops Chrome from activating itself; a failed
-- command says so instead of the card just vanishing.
-- key -> the app you were in when you clicked (and when); a later
-- claudeNudgeDismissKey(key, true) — the step is done and its window went back
-- to the Dock from under you — hands focus back to it.
claudeNudgeReturnTo = claudeNudgeReturnTo or {}
local RETURN_TTL_S = 15 * 60

local function runAction(action, key)
    if key then claudeNudgeReturnTo[key] = { app = hs.application.frontmostApplication(), at = os.time() } end
    -- A table is an argv list (program first) and runs without a shell; a string is a shell command.
    local program, args = "/bin/sh", { "-c", action }
    if type(action) == "table" then program, args = action[1], { table.unpack(action, 2) } end
    local task
    task = hs.task.new(program, function(code, _, stderr)
        claudeNudgeTasks[task] = nil
        if code == 0 then
            local chrome = hs.application.get("Google Chrome")
            if chrome then chrome:activate() end
        else
            hs.alert.show("Не открылось: " .. (stderr or ""):sub(1, 160), 6)
        end
    end, args)
    if not task then return hs.alert.show("Не открылось: нет программы " .. tostring(program), 6) end
    claudeNudgeTasks[task] = true
    task:start()
end

-- What a click on a card (or a summary row) does: the action, else the chat.
local function activate(action, session, key)
    if action then
        runAction(action, key)
    elseif session then
        openChat(session)
    end
end

local showItems, removeFromSummary  -- below: the summary card and what feeds it

-- The screen cards go to: the one with focus, else the primary; nil when there is none
-- (lid closed, display asleep).
local function screenFrame()
    local screen = hs.screen.mainScreen() or hs.screen.primaryScreen()
    return screen and screen:frame()
end

local function relayout()
    local screen = screenFrame()
    if not screen then return end
    local top = screen.y + 40
    for _, n in ipairs(claudeNudges) do
        local f = n.canvas:frame()
        n.canvas:frame({ x = screen.x + screen.w - f.w - 20, y = top, w = f.w, h = f.h })
        top = top + f.h + 10
    end
end

function claudeNudgeDismiss(canvas)
    for i, n in ipairs(claudeNudges) do
        if n.canvas == canvas then
            table.remove(claudeNudges, i)
            break
        end
    end
    canvas:delete(0.15)
    relayout()
end

local function removeKeyed(key)
    for i = #claudeNudges, 1, -1 do
        if claudeNudges[i].key == key then claudeNudgeDismiss(claudeNudges[i].canvas) end
    end
end

-- The caller's step is done: dismiss its cards. With returnFocus, also go
-- back to the app the click came from — only while Chrome is still in front,
-- so if you have moved on yourself you are left alone.
function claudeNudgeDismissKey(key, returnFocus)
    removeKeyed(key)
    Q.remove(claudeNudgeQueue.queue, key)
    removeFromSummary(key)
    local back = claudeNudgeReturnTo[key]
    claudeNudgeReturnTo[key] = nil
    if not (returnFocus and back and os.time() - back.at < RETURN_TTL_S) then return true end
    local front = hs.application.frontmostApplication()
    if front and front:name() == "Google Chrome" and back.app:isRunning() and back.app:name() ~= "Google Chrome" then
        back.app:activate()
    end
    return true
end

local MAX_OPTIONS, BTN_H, BTN_GAP, BTN_CHARS = 4, 26, 6, 40

local function drawCard(title, body, session, action, key, options)
    options = options or {}
    local screen = screenFrame()
    if not screen then
        print("claude-nudge: no screen, card not shown: " .. tostring(title))
        return false
    end
    local w = 380
    local pad = 16
    local titleH = 24
    local lines = 0  -- ~42 characters per line; count characters, not UTF-8 bytes
    for seg in (body .. "\n"):gmatch("([^\n]*)\n") do
        lines = lines + math.max(1, math.ceil((utf8.len(seg) or #seg) / 42))
    end
    local bodyH = math.max(20, lines * 19)
    local buttonsH = #options > 0 and (#options + 1) * (BTN_H + BTN_GAP) or 0
    local h = titleH + bodyH + pad * 2 + 14 + buttonsH
    local x = screen.x + screen.w - w - 20
    local c = hs.canvas.new({ x = x, y = screen.y + 40, w = w, h = h })
    c:level(hs.canvas.windowLevels.overlay)
    c:behavior(hs.canvas.windowBehaviors.canJoinAllSpaces)

    c[1] = { type = "rectangle", action = "fill",
             fillColor = { red = 0.08, green = 0.09, blue = 0.12, alpha = 0.97 },
             roundedRectRadii = { xRadius = 12, yRadius = 12 } }
    c[2] = { type = "rectangle", action = "stroke", strokeWidth = 2,
             strokeColor = { red = 0.98, green = 0.62, blue = 0.20, alpha = 1.0 },
             roundedRectRadii = { xRadius = 12, yRadius = 12 } }
    c[3] = { type = "text", text = title,
             textColor = { red = 0.98, green = 0.72, blue = 0.30, alpha = 1 },
             textSize = 15, textFont = "Menlo-Bold",
             frame = { x = pad, y = pad - 4, w = w - pad * 2 - 24, h = titleH } }
    c[4] = { type = "text", text = body,
             textColor = { white = 0.92, alpha = 1 },
             textSize = 13, textFont = "Menlo",
             frame = { x = pad, y = pad + titleH - 6, w = w - pad * 2, h = bodyH + 8 } }
    c[5] = { type = "text",
             text = #options > 0 and "" or action and "нажми — откроется окно" or session and "нажми — откроется чат" or "нажми, чтобы закрыть",
             textColor = { white = 0.45, alpha = 1 },
             textSize = 10, textFont = "Menlo",
             frame = { x = pad, y = h - pad - 4, w = w - pad * 2, h = 14 } }

    c[6] = { type = "text", text = "✕", id = "close", trackMouseUp = true,
             textColor = { white = 0.6, alpha = 1 }, textSize = 15,
             frame = { x = w - 30, y = 8, w = 22, h = 22 } }

    local top = pad + titleH - 6 + bodyH + 8
    for i = 1, #options + (#options > 0 and 1 or 0) do
        local id = options[i] and ("opt" .. i) or "other"
        local label = options[i] and Q.cut(options[i]:gsub("%s+", " "), BTN_CHARS) or "✏️ Другое"
        c[#c + 1] = { type = "rectangle", action = "fill", id = id, trackMouseUp = true,
                 fillColor = { red = 0.20, green = 0.17, blue = 0.12, alpha = 1 },
                 roundedRectRadii = { xRadius = 6, yRadius = 6 },
                 frame = { x = pad, y = top, w = w - pad * 2, h = BTN_H } }
        c[#c + 1] = { type = "text", text = label, id = id, trackMouseUp = true,
                 textColor = { red = 0.98, green = 0.72, blue = 0.30, alpha = 1 },
                 textSize = 13, textFont = "Menlo",
                 frame = { x = pad + 8, y = top + 4, w = w - pad * 2 - 16, h = BTN_H - 4 } }
        top = top + BTN_H + BTN_GAP
    end

    c:clickActivating(false)
    c:mouseCallback(function(canvas, event, id)
        if event == "mouseUp" then
            claudeNudgeDismiss(canvas)  -- first: a failing action must not leave the card
            local n = tonumber((id or ""):match("^opt(%d+)$"))
            if id == "close" then
                Q.record(claudeNudgeQueue, key, "dismissed")
            elseif n and options[n] then
                Q.record(claudeNudgeQueue, key, "chose:" .. n)
            else
                Q.record(claudeNudgeQueue, key, "opened")
                local ok, err = pcall(activate, action, session, key)
                if not ok then hs.alert.show("Не открылось: " .. tostring(err):sub(1, 160), 6) end
            end
        end
    end)
    c:canvasMouseEvents(true, true)
    c:show(0.2)

    table.insert(claudeNudges, { canvas = c, key = key,
        item = { title = title, body = body, session = session, action = action, key = key, options = options, at = os.time() } })
    relayout()
    return true
end

-- The summary card for cards held back during a share. A click on a row does what a
-- click on that card would, and the row goes; the ✕ drops the whole summary.
local SUMMARY_ROWS, ROW_H, ROW_CHARS = 6, 22, 40

local function summaryEntry()
    for _, n in ipairs(claudeNudges) do
        if n.summary then return n end
    end
end

local function drawSummary(items)
    local screen = screenFrame()
    if not screen then
        print("claude-nudge: no screen, summary not shown")
        return false
    end
    local w = 380
    local pad = 16
    local titleH = 24
    local rows, more = Q.rows(items, SUMMARY_ROWS, ROW_CHARS)
    local h = titleH + (#rows + (more > 0 and 1 or 0)) * ROW_H + pad * 2 + 14
    local x = screen.x + screen.w - w - 20
    local c = hs.canvas.new({ x = x, y = screen.y + 40, w = w, h = h })
    c:level(hs.canvas.windowLevels.overlay)
    c:behavior(hs.canvas.windowBehaviors.canJoinAllSpaces)

    c[1] = { type = "rectangle", action = "fill",
             fillColor = { red = 0.08, green = 0.09, blue = 0.12, alpha = 0.97 },
             roundedRectRadii = { xRadius = 12, yRadius = 12 } }
    c[2] = { type = "rectangle", action = "stroke", strokeWidth = 2,
             strokeColor = { red = 0.98, green = 0.62, blue = 0.20, alpha = 1.0 },
             roundedRectRadii = { xRadius = 12, yRadius = 12 } }
    c[3] = { type = "text", text = (claudeNudgeQueue.lastHoldShared == false and "Пока было тихо: " or "Пока ты шарил: ") .. #items,
             textColor = { red = 0.98, green = 0.72, blue = 0.30, alpha = 1 },
             textSize = 15, textFont = "Menlo-Bold",
             frame = { x = pad, y = pad - 4, w = w - pad * 2 - 24, h = titleH } }
    local top = pad + titleH - 6
    for i, row in ipairs(rows) do
        c[3 + i] = { type = "text", text = row.text, id = "row" .. i, trackMouseUp = true,
                 textColor = { white = 0.92, alpha = 1 },
                 textSize = 13, textFont = "Menlo",
                 frame = { x = pad, y = top, w = w - pad * 2, h = ROW_H } }
        top = top + ROW_H
    end
    if more > 0 then
        c[#rows + 4] = { type = "text", text = "… и ещё " .. more,
                 textColor = { white = 0.6, alpha = 1 },
                 textSize = 13, textFont = "Menlo",
                 frame = { x = pad, y = top, w = w - pad * 2, h = ROW_H } }
    end
    local n = #rows + (more > 0 and 4 or 3)
    c[n + 1] = { type = "text", text = "нажми на строку — откроется она",
             textColor = { white = 0.45, alpha = 1 },
             textSize = 10, textFont = "Menlo",
             frame = { x = pad, y = h - pad - 4, w = w - pad * 2, h = 14 } }
    c[n + 2] = { type = "text", text = "✕", id = "close", trackMouseUp = true,
             textColor = { white = 0.6, alpha = 1 }, textSize = 15,
             frame = { x = w - 30, y = 8, w = 22, h = 22 } }

    c:clickActivating(false)
    c:mouseCallback(function(canvas, event, id)
        if event ~= "mouseUp" then return end
        if id == "close" then
            claudeNudgeDismiss(canvas)
            for _, it in ipairs(items) do Q.record(claudeNudgeQueue, it.key, "dismissed") end
            return
        end
        local row = rows[tonumber((id or ""):match("^row(%d+)$"))]
        if not row then return end
        local entry = summaryEntry()
        for i, it in ipairs(entry.summary) do
            if it == row.item then
                table.remove(entry.summary, i)
                break
            end
        end
        claudeNudgeDismiss(canvas)
        Q.record(claudeNudgeQueue, row.item.key, "opened")
        local ok, err = pcall(activate, row.item.action, row.item.session, row.item.key)
        if not ok then hs.alert.show("Не открылось: " .. tostring(err):sub(1, 160), 6) end
        showItems(entry.summary)
    end)
    c:canvasMouseEvents(true, true)
    c:show(0.2)

    table.insert(claudeNudges, { canvas = c, summary = items })
    relayout()
    return true
end

-- One item is shown as its own card, several as the summary.
function showItems(items)
    if #items == 1 then
        local it = items[1]
        return drawCard(it.title, it.body, it.session, it.action, it.key, it.options)
    elseif #items > 1 then
        return drawSummary(items)
    end
end

-- A key was re-asked or its step is done: drop it from a summary on screen too.
function removeFromSummary(key)
    local entry = summaryEntry()
    if not entry or not Q.remove(entry.summary, key) then return end
    claudeNudgeDismiss(entry.canvas)
    showItems(entry.summary)
end

local function flush(items)
    local shown = summaryEntry()
    if shown then  -- an earlier summary nobody touched: fold it in
        local all = {}
        for _, it in ipairs(shown.summary) do Q.add(all, it) end
        for _, it in ipairs(items) do Q.add(all, it) end
        claudeNudgeDismiss(shown.canvas)
        items = all
    end
    showItems(items)
end

-- Screen capture state, from nudge/claude-share-state (see install.sh). A missing
-- or failing detector means `unknown`: cards show as before, with one console line.
local function shareStateBin()
    local home = os.getenv("CLAUDE_ACCOUNTS_HOME")
    if not home or home == "" then home = os.getenv("HOME") .. "/.claude-accounts" end
    return home .. "/bin/claude-share-state"
end

-- The capture or the quiet mode just began: nothing may stay on screen. Every card and
-- summary goes back to the queue with what it was raised with.
local function hideShown()
    local shown, items = {}, {}
    for _, n in ipairs(claudeNudges) do
        shown[#shown + 1] = n.canvas
        for _, it in ipairs(n.summary or { n.item }) do items[#items + 1] = it end
    end
    for _, canvas in ipairs(shown) do claudeNudgeDismiss(canvas) end
    Q.holdShown(claudeNudgeQueue, items)
end

-- isPoll: the answer comes from the timer's poll (only those count towards "the
-- detector keeps failing"); otherwise from the check before a card.
local function applyCapture(word, why, isPoll)
    local state, warn = Q.observe(claudeNudgeQueue, word, isPoll)
    if warn then
        print("claude-nudge: screen-share state unknown, cards show as usual" .. (why and why ~= "" and (": " .. why) or ""))
        hs.alert.show("Не вижу, шаришь ли ты — карточки идут как обычно", 6)
    end
    local items, began = Q.update(claudeNudgeQueue, { capture = state })
    if began then hideShown() end
    if items then flush(items) end
end

local FRESH_S = 3
local lastPollAt
local pollTask, pollStarted  -- the timer's detector run (poll, below)

-- Asked right before a card is drawn, so a share that began since the last poll
-- still holds it back. A poll's answer younger than FRESH_S is used as it is.
local function freshCheck()
    if claudeNudgeQueue.capture == "sharing" then return end  -- the poll ends it
    -- A detector run is already going (maybe hanging): never block Hammerspoon on a second one.
    if pollTask and pollTask:isRunning() then return end
    if lastPollAt and hs.timer.secondsSinceEpoch() - lastPollAt < FRESH_S then return end
    local bin = shareStateBin()
    if not hs.fs.attributes(bin) then return applyCapture("unknown", "no " .. bin, false) end
    -- At most 1 s: this runs on Hammerspoon's main thread (a killed run reads as unknown).
    local out = hs.execute("/usr/bin/perl -e 'alarm 1; exec @ARGV' '" .. (bin:gsub("'", "'\\''")) .. "'")
    applyCapture(Q.parseState(out), nil, false)
end

local function poll()
    if pollTask and pollTask:isRunning() then
        if os.time() - pollStarted > 10 then pollTask:terminate() end
        return
    end
    local bin = shareStateBin()
    if not hs.fs.attributes(bin) then
        lastPollAt = hs.timer.secondsSinceEpoch()
        return applyCapture("unknown", "no " .. bin, true)
    end
    pollStarted = os.time()
    pollTask = hs.task.new(bin, function(_, stdout, stderr)
        lastPollAt = hs.timer.secondsSinceEpoch()
        applyCapture(Q.parseState(stdout), (stderr or ""):sub(1, 160), true)
    end)
    pollTask:start()
end

if claudeNudgeTimer then claudeNudgeTimer:stop() end
claudeNudgeTimer = hs.timer.doEvery(3, poll)
poll()

-- The manual quiet mode behaves like a share until it is switched off.
function claudeNudgeSetQuiet(on)
    hs.alert.show(on and "Тихо" or "Снова зову")
    local items, began = Q.update(claudeNudgeQueue, { quiet = on })
    if began then hideShown() end
    if items then flush(items) end
end

if claudeNudgeHotkey then claudeNudgeHotkey:delete() end
claudeNudgeHotkey = hs.hotkey.bind({ "ctrl", "alt", "cmd" }, "q", function()
    claudeNudgeSetQuiet(not claudeNudgeQueue.quiet)
end)

-- open: the card (or a summary row) is on screen; queued: held back; gone: clicked or
-- closed; unknown: a key this Lua session never saw (e.g. Hammerspoon was reloaded).
function claudeNudgeState(key)
    if key == nil or key == "" then return "unknown" end
    local isOpen = false
    for _, n in ipairs(claudeNudges) do
        if n.key == key or (n.summary and Q.has(n.summary, key)) then isOpen = true end
    end
    return Q.stateOf(claudeNudgeQueue, key, isOpen)
end

-- What the user did with a card that is no longer on screen: "chose:N" (the N-th
-- option button), "opened" (the card, or "Другое", opened the chat) or "dismissed"
-- (the ✕); "" while it is open or queued, and for a card taken down by the caller.
function claudeNudgeOutcome(key)
    if claudeNudgeState(key) ~= "gone" then return "" end
    return Q.outcomeOf(claudeNudgeQueue, key)
end

function claudeNudge(title, body, session, action, key, options)
    if session == "" then session = nil end
    local kept = {}
    for _, o in ipairs(type(options) == "table" and options or {}) do
        if type(o) == "string" and o ~= "" and #kept < MAX_OPTIONS then kept[#kept + 1] = o end
    end
    options = #kept > 0 and kept or nil
    if action == "" or (type(action) == "table" and #action == 0) then action = nil end
    if key == "" then key = nil end
    if key then Q.markSeen(claudeNudgeQueue, key, os.time()) end
    if key then  -- a re-ask replaces the card; focus untouched, old return target dropped
        removeKeyed(key)
        claudeNudgeReturnTo[key] = nil
        removeFromSummary(key)
    end
    freshCheck()
    if Q.suppressed(claudeNudgeQueue) then
        Q.enqueue(claudeNudgeQueue, { title = title, body = body, session = session, action = action, key = key, options = options, at = os.time() })
        return true
    end
    return drawCard(title, body, session, action, key, options)
end

-- Entry points for a user-browser notify hook. The hook writes every value it
-- received (all untrusted) as raw bytes into files of a private temp dir and passes
-- only that dir's path, so no received text is ever part of Lua code.
local function readNudgeDir(dir)
    if type(dir) ~= "string" or not dir:match("^[%w/._-]+$") or not dir:find("/ub%-notify%.")
        or dir:find("/%.%./") or dir:find("/%.%.$") then return nil end
    local files = {}
    for _, name in ipairs({ "key", "title", "body", "argv", "session", "return" }) do
        local f = io.open(dir .. "/" .. name, "rb")
        if f then
            files[name] = f:read("a")
            f:close()
            os.remove(dir .. "/" .. name)
        end
    end
    os.remove(dir)
    return files
end

function claudeNudgeFromDir(dir)
    local v = readNudgeDir(dir)
    if not v then return false end
    local argv = {}
    for part in (v.argv or ""):gmatch("([^\0]*)\0") do table.insert(argv, part) end
    if #argv == 0 then argv = nil end
    return claudeNudge(v.title or "", v.body or "", v.session or "", argv or "", v.key or "")
end

function claudeNudgeDismissFromDir(dir)
    local v = readNudgeDir(dir)
    if not v or not v.key or v.key == "" then return false end
    return claudeNudgeDismissKey(v.key, v["return"] == "true")
end
