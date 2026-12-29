export const workerPanelUI = String.raw`
local ui = {}
local function node(kind, props, children)
	local out = {k = kind}
	if props and next(props) ~= nil then out.p = props end
	if children and #children > 0 then out.c = children end
	return out
end
ui.node = node
ui.span = function(t, s) return {t = t, s = s} end
ui.text = function(spans) return node('text', {spans = spans}) end
ui.col = function(children) return node('col', {gap = 'sm'}, children) end
ui.row = function(children) return node('row', {gap = 'sm'}, children) end
ui.rule = function(label) return node('rule', label and {label = label} or nil) end
ui.badge = function(t, tone) return node('badge', {text = t, tone = tone}) end
ui.button = function(text, props)
	local p = {}
	if props then for k, v in pairs(props) do p[k] = v end end
	p.text = text
	return node('button', p)
end
ui.stats = function(items) return node('stats', {items = items}) end
ui.card = function(head, children, props)
	local p = {}
	if props then for k, v in pairs(props) do p[k] = v end end
	p.head = head
	return node('card', p, children)
end

local function walk_nodes(root, out)
	out = out or {}
	if type(root) ~= 'table' then return out end
	if type(root.k) == 'string' then table.insert(out, root) end
	if type(root.c) == 'table' then
		for _, child in ipairs(root.c) do walk_nodes(child, out) end
	end
	return out
end
local function view_nodes(view)
	local out = {}
	if view and view.main then walk_nodes(view.main, out) end
	if view and view.dock then walk_nodes(view.dock, out) end
	return out
end
`
