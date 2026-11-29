class_name GOStreamer
extends Node3D
## World streaming: loads the chunks of a world around the camera on loader threads and puts them in the tree
## a slice per frame, so flying through a big world never stalls on a load.
##
## The manifest (JSON) lists the chunks; all coordinates are in this node's local space:
## {"version":1,"cell_size":64,"load_radius":192,"unload_radius":256,"chunks":[
##   {"id":"c_0_0","scene":"res://world/chunks/c_0_0.tscn","center":[x,y,z],"aabb":[minx,miny,minz,maxx,maxy,maxz],
##    "lod_scene":"res://... (optional far stand-in)","lod_radius":900,"cost":123,
##    "load_radius":600,"unload_radius":700 (optional, for this chunk only)}]}
## The node may have ordinary children of its own; the streamer only touches the chunks it loaded.
## A loaded chunk's root becomes a direct child of this node, named after the chunk id, with its own transform.
##
## A world built from code streams the same way through a generator source (register_source): the streamer
## asks the game for the nodes of a grid cell when the cell comes in range and gives them back when it leaves.
##
## With GOOrigin (floating origin) the streamer is told about each shift (shift_origin): the manifest and the cells
## stay where they are in the world, the loaded nodes move back with everything else, and nothing reloads.

signal chunk_loaded(id: String)
signal chunk_unloaded(id: String)
## Emitted when everything in range is loaded and nothing is left to load, attach or free.
signal settled()
## A cell of a generator source is in the tree (get_cell_node() is null when its build returned null).
signal cell_loaded(source: StringName, cell: Vector3i)
signal cell_unloaded(source: StringName, cell: Vector3i)

enum { UNLOADED, LOADING, ATTACHING, LOADED, UNLOADING }

# By path, not by its class_name: a project run from the command line (no editor scan, no --import) has no
# global class cache yet, and GOLod would not be declared.
const _GOLod := preload("go_lod.gd")

## JSON manifest of the chunks.
@export_file("*.json") var manifest_path: String = ""
## Chunks whose box is nearer than this are loaded. 0: the manifest's value.
@export var load_radius: float = 0.0
## Loaded chunks farther than this are freed. 0: the manifest's value. Keep it above load_radius (hysteresis).
@export var unload_radius: float = 0.0
## Milliseconds per frame the streamer may spend attaching and freeing nodes.
@export var frame_budget_ms: float = 2.0
## Scenes loading at the same time.
@export var max_concurrent_loads: int = 3
## Load chunks ahead of the movement first, and start on the ones the target reaches within look_ahead_seconds.
@export var predictive: bool = true
@export var look_ahead_seconds: float = 2.0
## Node3D the world loads around. Empty: the viewport's current Camera3D.
@export var target: NodePath = NodePath("")
## Build each chunk's nodes on a worker thread instead of the main thread. Faster frames while loading; leave
## it off when chunk scenes hold nodes whose scripts touch the scene tree or other nodes in _init.
@export var threaded_instantiate: bool = false
## Start streaming when the node enters the tree.
@export var autostart: bool = true

var cell_size: float = 64.0

var _chunks: Array[Dictionary] = []
var _by_id: Dictionary = {}
var _active: bool = false
var _settled: bool = false
var _has_focus_override: bool = false
var _focus_override: Vector3 = Vector3.ZERO
var _last_focus: Vector3 = Vector3.ZERO
var _has_last_focus: bool = false
var _velocity: Vector3 = Vector3.ZERO
var _queue: Array[Dictionary] = []
var _loading_count: int = 0
var _attaching: Array[Dictionary] = []
var _freeing: Array[Node] = []
var _lod_loading: Array[Dictionary] = []
var _last_attach_ms: float = 0.0
var _max_attach_ms: float = 0.0
var _max_instantiate_ms: float = 0.0
var _loads_total: int = 0
var _unloads_total: int = 0
# Radii that came from a manifest (the export was 0) follow the next manifest too.
var _load_radius_from_manifest: bool = false
var _unload_radius_from_manifest: bool = false
# Threaded loads of chunks that a new manifest dropped: collected when they are done, so the loader lets go.
var _abandoned: PackedStringArray = PackedStringArray()
# Sum of the origin shifts, in this node's local space: manifest and cell coordinates are local + _origin_offset.
var _origin_offset: Vector3 = Vector3.ZERO
# Generator sources by name, and the records of their cells that are in range or on their way (by chunk id).
var _sources: Dictionary = {}
var _cells: Dictionary = {}


func _init() -> void:
	# GOOrigin tells the nodes of this group about a shift instead of moving them.
	add_to_group(&"go_origin_shift")


func _ready() -> void:
	if manifest_path != "":
		load_manifest(manifest_path)
	if autostart:
		start()


## Reads a manifest. Can be called while streaming: a chunk that the new manifest lists again (same id and
## scene) keeps what it is doing, and loaded ones stay until they fall out of range; a chunk it no longer lists
## is unloaded.
func load_manifest(path: String) -> bool:
	if not FileAccess.file_exists(path):
		push_error("GOStreamer: manifest %s not found" % path)
		return false
	var parsed: Variant = JSON.parse_string(FileAccess.get_file_as_string(path))
	if not (parsed is Dictionary) or not ((parsed as Dictionary).get("chunks") is Array):
		push_error("GOStreamer: %s is not a chunk manifest" % path)
		return false
	var manifest: Dictionary = parsed
	manifest_path = path
	cell_size = float(manifest.get("cell_size", 64.0))
	if load_radius <= 0.0 or _load_radius_from_manifest:
		load_radius = float(manifest.get("load_radius", cell_size * 3.0))
		_load_radius_from_manifest = true
	if unload_radius <= 0.0 or _unload_radius_from_manifest:
		unload_radius = float(manifest.get("unload_radius", load_radius + cell_size))
		_unload_radius_from_manifest = true
	unload_radius = maxf(unload_radius, load_radius)
	var previous: Dictionary = _by_id.duplicate()
	var chunks: Array[Dictionary] = []
	var by_id := {}
	for entry: Variant in manifest["chunks"]:
		if not (entry is Dictionary):
			continue
		var data: Dictionary = entry
		var center := _vec3(data.get("center"), Vector3.ZERO)
		var box := AABB(center, Vector3.ZERO)
		var raw: Variant = data.get("aabb")
		if raw is Array and (raw as Array).size() >= 6:
			var numbers: Array = raw
			var low := Vector3(float(numbers[0]), float(numbers[1]), float(numbers[2]))
			var high := Vector3(float(numbers[3]), float(numbers[4]), float(numbers[5]))
			box = AABB(low, high - low).abs()
		else:
			box = AABB(center - Vector3.ONE * cell_size * 0.5, Vector3.ONE * cell_size)
		var id := str(data.get("id", "chunk_%d" % chunks.size()))
		var scene := str(data.get("scene", ""))
		var chunk: Dictionary = {}
		var old: Variant = previous.get(id)
		# The same record is kept, not a copy: load jobs, attach jobs and worker threads refer to it.
		if old is Dictionary and ((old as Dictionary)["scene"] == scene or (old as Dictionary)["state"] == UNLOADED):
			chunk = old
			previous.erase(id)
		else:
			chunk = {"id": id, "state": UNLOADED, "node": null, "lod_node": null, "lod_state": UNLOADED, "wanted": false,
					"priority": 0.0, "task": -1, "built": null, "lod_scene": ""}
		var lod_scene := str(data.get("lod_scene", ""))
		if chunk["lod_scene"] != lod_scene:
			_drop_lod(chunk)
		chunk["scene"] = scene
		chunk["aabb"] = box
		chunk["lod_scene"] = lod_scene
		chunk["lod_radius"] = float(data.get("lod_radius", 0.0))
		chunk["load_radius"] = float(data.get("load_radius", 0.0))
		chunk["unload_radius"] = float(data.get("unload_radius", 0.0))
		chunk["flat"] = false
		chunks.append(chunk)
		by_id[id] = chunk
	# What the new manifest does not list (or lists with another scene) goes.
	for id: Variant in previous:
		_drop_chunk(previous[id])
	_chunks = chunks
	_by_id = by_id
	_queue.clear()
	_settled = false
	return true


func start() -> void:
	_active = true
	set_process(true)


## Stops loading and unloading; what is loaded stays.
func stop() -> void:
	_active = false


## Streams around this position (in this node's local space) instead of the target node. See clear_focus().
func set_focus_position(local_position: Vector3) -> void:
	_has_focus_override = true
	# Kept in manifest space, so an origin shift after the call does not move the point.
	_focus_override = local_position + _origin_offset


func clear_focus() -> void:
	_has_focus_override = false


## True when everything in range is in the tree and no work is left.
func is_settled() -> bool:
	return _settled


## Ids of the chunks that are fully loaded.
func get_loaded_ids() -> PackedStringArray:
	var ids := PackedStringArray()
	for chunk: Dictionary in _chunks:
		if chunk["state"] == LOADED:
			ids.append(chunk["id"])
	return ids


## The root node of a loaded chunk (or of a generated cell, by its id), or null.
func get_chunk_node(id: String) -> Node:
	var chunk: Variant = _by_id.get(id)
	if chunk == null:
		chunk = _cells.get(id)
	if chunk is Dictionary and (chunk as Dictionary)["state"] == LOADED:
		return (chunk as Dictionary)["node"]
	return null


## Streams the cells of a world that code builds, around the same focus and with the same prediction, radii,
## max_concurrent_loads and frame_budget_ms as the manifest's chunks. Cells are cubes of `size` metres on a grid
## in this node's local space; cell (x, y, z) spans Vector3(x, y, z) * size to that plus size.
## build(cell: Vector3i) -> Node makes the cell's nodes (null: nothing there). It runs on a WorkerThreadPool task
## (options.threaded, default true), so it must not touch the scene tree: no get_tree(), no nodes that are in the
## tree, no add_child to them; make new nodes and resources, give them children, and return the root. The streamer
## moves the root to the cell's corner (options.place, default true: build works in cell coordinates), attaches its
## children a slice per frame and takes them apart a slice per frame when the cell goes.
## release(cell: Vector3i, node: Node) is called on the main thread once for every build that ran, when its cell
## goes (node is null for an empty cell); return true to keep the node yourself (a pool), otherwise it is freed.
## options: threaded, place, load_radius and unload_radius (default: the streamer's load_radius, or three cells,
## and one cell more), y_min and y_max (rows of cells, default 0 and 0: one row, measured on the ground plane, so
## the height of the focus does not count). Registering a name again replaces that source.
func register_source(id: StringName, size: float, build: Callable, release: Callable = Callable(), options: Dictionary = {}) -> bool:
	if size <= 0.0 or not build.is_valid():
		push_error("GOStreamer: source %s needs a cell size above 0 and a valid build callable" % id)
		return false
	if _sources.has(id):
		unregister_source(id)
	var reach := float(options.get("load_radius", 0.0))
	if reach <= 0.0:
		reach = load_radius if load_radius > 0.0 else size * 3.0
	var leave := float(options.get("unload_radius", 0.0))
	if leave <= 0.0:
		leave = reach + size
	var low := int(options.get("y_min", 0))
	var high := maxi(int(options.get("y_max", 0)), low)
	_sources[id] = {
		"name": id, "prefix": String(id).validate_node_name(), "size": size, "build": build, "release": release,
		"threaded": bool(options.get("threaded", true)), "place": bool(options.get("place", true)),
		"load_radius": reach, "unload_radius": maxf(leave, reach), "y_min": low, "y_max": high,
		"scanned": false, "scan_focus": Vector3.ZERO, "scan_ahead": Vector3.ZERO,
	}
	_settled = false
	return true


## Takes a source out: its cells unload (release is called for them) and nothing more is built.
func unregister_source(id: StringName) -> void:
	if not _sources.has(id):
		return
	for chunk: Dictionary in _cells.values():
		if chunk["source"] == id:
			_drop_chunk(chunk)
			_cells.erase(chunk["id"])
	_queue = _queue.filter(func(chunk: Dictionary) -> bool: return chunk.get("source", &"") != id)
	_sources.erase(id)
	_settled = false


## The node of a generated cell that is loaded, or null (also for an empty cell).
func get_cell_node(id: StringName, cell: Vector3i) -> Node:
	var source: Variant = _sources.get(id)
	if not (source is Dictionary):
		return null
	return get_chunk_node(_cell_id(source, cell))


## The cells of a source that are loaded (empty ones too).
func get_loaded_cells(id: StringName) -> Array[Vector3i]:
	var cells: Array[Vector3i] = []
	for chunk: Dictionary in _cells.values():
		if chunk["source"] == id and chunk["state"] == LOADED:
			cells.append(chunk["cell"])
	return cells


## Called by GOOrigin when the world moves back by `offset` (global space): the streamer's children move with it,
## and the manifest and the cells stay where they are in the world, so nothing reloads.
func shift_origin(offset: Vector3) -> void:
	var local := offset
	if is_inside_tree():
		local = global_transform.basis.inverse() * offset
	else:
		local = basis.inverse() * offset
	_origin_offset += local
	for child: Node in get_children():
		var node := child as Node3D
		if node == null:
			continue
		if node.top_level and node.is_inside_tree():
			node.global_position -= offset
		else:
			node.position -= local


## The sum of the origin shifts so far, in this node's local space (manifest position = local position + this).
func get_origin_offset() -> Vector3:
	return _origin_offset


func get_stats() -> Dictionary:
	var loaded := 0
	var lods := 0
	for chunk: Dictionary in _chunks:
		if chunk["state"] == LOADED:
			loaded += 1
		if chunk["lod_state"] == LOADED:
			lods += 1
	var cells_loaded := 0
	for chunk: Dictionary in _cells.values():
		if chunk["state"] == LOADED:
			cells_loaded += 1
	return {
		"chunks": _chunks.size(),
		"loaded": loaded,
		"sources": _sources.size(),
		"cells": _cells.size(),
		"cells_loaded": cells_loaded,
		"loading": _loading_count + _attaching.size(),
		"queued": _queue.size(),
		"unloading": _freeing.size(),
		"lod_proxies": lods,
		"last_attach_ms": _last_attach_ms,
		"max_attach_ms": _max_attach_ms,
		"max_instantiate_ms": _max_instantiate_ms,
		"loads_total": _loads_total,
		"unloads_total": _unloads_total,
		"settled": _settled,
	}


## Loads every chunk now, on this thread, without a budget, and the generated cells that are in range or on their
## way. For baking, tests and tools; not for gameplay.
func load_all_blocking() -> void:
	for chunk: Dictionary in _chunks:
		_complete(chunk)
	for chunk: Dictionary in _cells.values():
		if chunk["state"] != UNLOADED or chunk["wanted"]:
			_complete(chunk)
	_queue.clear()


## Puts one chunk or cell in the tree now, whatever it was doing.
func _complete(chunk: Dictionary) -> void:
	if chunk["state"] == LOADED:
		return
	var had_task: bool = chunk["state"] == LOADING and int(chunk["task"]) >= 0
	if had_task:
		WorkerThreadPool.wait_for_task_completion(int(chunk["task"]))
		chunk["task"] = -1
	var root: Node = chunk["built"] if chunk["built"] is Node else null
	chunk["built"] = null
	if chunk["state"] == ATTACHING:
		for job: Dictionary in _attaching:
			if job["chunk"] == chunk:
				var rest: Array[Node] = job["children"]
				for index: int in range(int(job["at"]), rest.size()):
					(chunk["node"] as Node).add_child(rest[index])
		_attaching = _attaching.filter(func(job: Dictionary) -> bool: return job["chunk"] != chunk)
		_finish_chunk(chunk)
		return
	if chunk["state"] == LOADING:
		_loading_count -= 1
	if chunk.has("src"):
		# A build that ran already counts, also when it made nothing (an empty cell).
		if not had_task:
			root = _call_build(chunk)
		if root == null:
			chunk["node"] = null
			_finish_chunk(chunk)
			return
	elif root == null:
		# Takes over a threaded load that is under way, or loads from scratch.
		var packed: PackedScene = null
		if ResourceLoader.load_threaded_get_status(chunk["scene"]) != ResourceLoader.THREAD_LOAD_INVALID_RESOURCE:
			packed = ResourceLoader.load_threaded_get(chunk["scene"]) as PackedScene
		else:
			packed = ResourceLoader.load(chunk["scene"], "PackedScene") as PackedScene
		if packed == null:
			push_error("GOStreamer: cannot load chunk %s (%s)" % [chunk["id"], chunk["scene"]])
			chunk["state"] = UNLOADED
			return
		root = packed.instantiate()
	root.name = chunk["id"]
	_place(chunk, root)
	add_child(root)
	chunk["node"] = root
	_finish_chunk(chunk)


func _vec3(value: Variant, fallback: Vector3) -> Vector3:
	if value is Array and (value as Array).size() >= 3:
		var numbers: Array = value
		return Vector3(float(numbers[0]), float(numbers[1]), float(numbers[2]))
	return fallback


func _focus() -> Variant:
	if _has_focus_override:
		return _focus_override
	var node: Node3D = null
	if not target.is_empty():
		node = get_node_or_null(target) as Node3D
	if node == null:
		var viewport := get_viewport()
		if viewport != null:
			node = viewport.get_camera_3d()
	if node == null:
		return null
	# In manifest space: where the focus is in the world as the manifest and the cells see it, shifts or not.
	return to_local(node.global_position) + _origin_offset


## Distance from a point to a box (0 inside it). Flat: on the ground plane, the box reaching up and down for ever.
func _distance(box: AABB, point: Vector3, flat: bool = false) -> float:
	var nearest := point.clamp(box.position, box.end)
	if flat:
		nearest.y = point.y
	return nearest.distance_to(point)


## The farthest load radius in use (the manifest's or a source's).
func _reach() -> float:
	var reach := load_radius
	for source: Dictionary in _sources.values():
		reach = maxf(reach, float(source["load_radius"]))
	return maxf(reach, 1.0)


func _cell_id(source: Dictionary, cell: Vector3i) -> String:
	return "%s_%d_%d_%d" % [source["prefix"], cell.x, cell.y, cell.z]


## Adds records for the cells of a source that came within its load radius of the focus or the point ahead. The
## grid is looked at again when either point moved a quarter cell since the last look.
func _scan_source(source: Dictionary, focus: Vector3, ahead: Vector3) -> void:
	var size: float = source["size"]
	if source["scanned"] and focus.distance_to(source["scan_focus"]) < size * 0.25 and ahead.distance_to(source["scan_ahead"]) < size * 0.25:
		return
	source["scanned"] = true
	source["scan_focus"] = focus
	source["scan_ahead"] = ahead
	_scan_around(source, focus)
	# Around each point, not the box between them: far ahead at speed, that box would be thousands of cells.
	if ahead.distance_to(focus) > size * 0.25:
		_scan_around(source, ahead)


func _scan_around(source: Dictionary, point: Vector3) -> void:
	var size: float = source["size"]
	var reach: float = source["load_radius"]
	var y_from: int = source["y_min"]
	var y_to: int = source["y_max"]
	var flat := y_from == y_to
	if not flat:
		y_from = maxi(y_from, floori((point.y - reach) / size))
		y_to = mini(y_to, floori((point.y + reach) / size))
	for x: int in range(floori((point.x - reach) / size), floori((point.x + reach) / size) + 1):
		for z: int in range(floori((point.z - reach) / size), floori((point.z + reach) / size) + 1):
			for y: int in range(y_from, y_to + 1):
				var cell := Vector3i(x, y, z)
				var id := _cell_id(source, cell)
				if _cells.has(id):
					continue
				var corner := Vector3(cell) * size
				var box := AABB(corner, Vector3.ONE * size)
				if _distance(box, point, flat) > reach:
					continue
				_cells[id] = {"id": id, "state": UNLOADED, "node": null, "lod_node": null, "lod_state": UNLOADED,
						"wanted": false, "priority": 0.0, "task": -1, "built": null, "scene": "", "lod_scene": "",
						"lod_radius": 0.0, "aabb": box, "load_radius": source["load_radius"],
						"unload_radius": source["unload_radius"], "flat": flat, "source": source["name"], "src": source,
						"cell": cell, "corner": corner}


func _process(delta: float) -> void:
	if _active:
		var focus: Variant = _focus()
		if focus != null:
			_update_wanted(focus, delta)
		_start_loads()
	_poll_loads()
	_spend_budget()
	var now_settled := _active and _has_last_focus and _queue.is_empty() and _loading_count == 0 \
			and _attaching.is_empty() and _freeing.is_empty() and _lod_loading.is_empty()
	if now_settled and not _settled:
		_settled = true
		settled.emit()
	elif not now_settled:
		_settled = false


func _update_wanted(focus: Vector3, delta: float) -> void:
	if _has_last_focus and delta > 0.0:
		var moved := (focus - _last_focus) / delta
		# A teleport is not a speed.
		_velocity = Vector3.ZERO if moved.length() > _reach() * 20.0 else _velocity.lerp(moved, 0.2)
	_last_focus = focus
	_has_last_focus = true
	var ahead := focus + _velocity * look_ahead_seconds if predictive else focus
	_queue.clear()
	for chunk: Dictionary in _chunks:
		_want(chunk, focus, ahead)
	if not _sources.is_empty():
		for source: Dictionary in _sources.values():
			_scan_source(source, focus, ahead)
		var gone: PackedStringArray = PackedStringArray()
		for chunk: Dictionary in _cells.values():
			_want(chunk, focus, ahead)
			# A cell that is out of range and has nothing on its way is forgotten (its nodes may still be freeing).
			if chunk["state"] == UNLOADED and not chunk["wanted"]:
				gone.append(chunk["id"])
		for id: String in gone:
			_cells.erase(id)
	if _queue.size() > 1:
		_queue.sort_custom(func(a: Dictionary, b: Dictionary) -> bool: return a["priority"] < b["priority"])


## Whether a chunk or cell is wanted from here, and what that starts: a load, an unload, a stand-in.
func _want(chunk: Dictionary, focus: Vector3, ahead: Vector3) -> void:
	var box: AABB = chunk["aabb"]
	var flat: bool = chunk["flat"]
	var near := _distance(box, focus, flat)
	var near_ahead := _distance(box, ahead, flat) if predictive else near
	var reach := minf(near, near_ahead)
	var state: int = chunk["state"]
	# A chunk may bring its own radii (layers: detail near, large objects far).
	var load_at: float = chunk["load_radius"] if chunk["load_radius"] > 0.0 else load_radius
	var unload_at: float = chunk["unload_radius"] if chunk["unload_radius"] > 0.0 else unload_radius
	if chunk["load_radius"] > 0.0 and chunk["unload_radius"] <= 0.0:
		unload_at = load_at + maxf(unload_radius - load_radius, 0.0)
	unload_at = maxf(unload_at, load_at)
	var wanted := reach <= load_at
	if state == LOADED or state == ATTACHING or state == LOADING:
		wanted = reach <= unload_at
	chunk["wanted"] = wanted
	# What lies ahead comes first; of two chunks equally far, the one being approached wins.
	chunk["priority"] = near * 0.5 + near_ahead * 0.5
	if wanted and state == UNLOADED and (chunk["scene"] != "" or chunk.has("src")):
		_queue.append(chunk)
	elif not wanted and state == LOADED:
		_unload(chunk)
	_update_lod(chunk, near)


func _update_lod(chunk: Dictionary, near: float) -> void:
	if chunk["lod_scene"] == "":
		return
	var lod_state: int = chunk["lod_state"]
	var radius: float = chunk["lod_radius"]
	var show: bool = chunk["state"] != LOADED and (radius <= 0.0 or near <= radius)
	# The stand-in stays until the real chunk is fully in the tree, so nothing pops out and in.
	if show and lod_state == UNLOADED:
		if ResourceLoader.load_threaded_request(chunk["lod_scene"], "PackedScene") == OK:
			chunk["lod_state"] = LOADING
			_lod_loading.append(chunk)
	elif not show and lod_state == LOADED:
		var node: Variant = chunk["lod_node"]
		if is_instance_valid(node):
			(node as Node).queue_free()
		chunk["lod_node"] = null
		chunk["lod_state"] = UNLOADED


func _start_loads() -> void:
	while _loading_count < max_concurrent_loads and not _queue.is_empty():
		var chunk: Dictionary = _queue.pop_front()
		if chunk.has("src"):
			var source: Dictionary = chunk["src"]
			chunk["state"] = LOADING
			chunk["task"] = -1
			chunk["built"] = null
			_loading_count += 1
			# Not threaded: built on the main thread in _poll_loads, one cell per frame.
			if source["threaded"]:
				chunk["task"] = WorkerThreadPool.add_task(_build_cell.bind(chunk, source["build"], chunk["cell"]), false, "GOStreamer build")
			continue
		var err := ResourceLoader.load_threaded_request(chunk["scene"], "PackedScene")
		if err != OK:
			push_error("GOStreamer: cannot load chunk %s (%s)" % [chunk["id"], chunk["scene"]])
			chunk["scene"] = ""
			continue
		chunk["state"] = LOADING
		chunk["task"] = -1
		chunk["built"] = null
		_loading_count += 1


func _poll_loads() -> void:
	var a := 0
	while a < _abandoned.size():
		var status := ResourceLoader.load_threaded_get_status(_abandoned[a])
		if status == ResourceLoader.THREAD_LOAD_IN_PROGRESS:
			a += 1
			continue
		if status == ResourceLoader.THREAD_LOAD_LOADED:
			ResourceLoader.load_threaded_get(_abandoned[a])
		_abandoned.remove_at(a)
	if _loading_count > 0:
		for chunk: Dictionary in _chunks:
			if chunk["state"] == LOADING:
				_poll_chunk(chunk)
		var built_here := false
		for chunk: Dictionary in _cells.values():
			if chunk["state"] != LOADING:
				continue
			if int(chunk["task"]) >= 0:
				_poll_chunk(chunk)
			elif not built_here:
				built_here = true
				var start := Time.get_ticks_usec()
				var root := _call_build(chunk)
				_max_instantiate_ms = maxf(_max_instantiate_ms, float(Time.get_ticks_usec() - start) / 1000.0)
				_begin_attach(chunk, root)
	var i := 0
	while i < _lod_loading.size():
		var chunk: Dictionary = _lod_loading[i]
		var status := ResourceLoader.load_threaded_get_status(chunk["lod_scene"])
		if status == ResourceLoader.THREAD_LOAD_IN_PROGRESS:
			i += 1
			continue
		_lod_loading.remove_at(i)
		chunk["lod_state"] = UNLOADED
		if status != ResourceLoader.THREAD_LOAD_LOADED:
			push_error("GOStreamer: loading %s failed" % chunk["lod_scene"])
			chunk["lod_scene"] = ""
			continue
		var packed := ResourceLoader.load_threaded_get(chunk["lod_scene"]) as PackedScene
		if packed == null or chunk["state"] == LOADED:
			continue
		var node := packed.instantiate()
		node.name = str(chunk["id"]) + "_lod"
		_place(chunk, node)
		add_child(node)
		chunk["lod_node"] = node
		chunk["lod_state"] = LOADED


## A chunk that is loading (or a cell whose build task runs): when its worker thread is done, or its scene is
## loaded, its attach starts.
func _poll_chunk(chunk: Dictionary) -> void:
	if int(chunk["task"]) >= 0:
		if WorkerThreadPool.is_task_completed(int(chunk["task"])):
			WorkerThreadPool.wait_for_task_completion(int(chunk["task"]))
			chunk["task"] = -1
			var built: Variant = chunk["built"]
			chunk["built"] = null
			_begin_attach(chunk, built as Node if built is Node else null)
		return
	var status := ResourceLoader.load_threaded_get_status(chunk["scene"])
	if status == ResourceLoader.THREAD_LOAD_IN_PROGRESS:
		return
	if status != ResourceLoader.THREAD_LOAD_LOADED:
		push_error("GOStreamer: loading chunk %s failed (%s)" % [chunk["id"], chunk["scene"]])
		chunk["state"] = UNLOADED
		chunk["scene"] = ""
		_loading_count -= 1
		return
	var packed := ResourceLoader.load_threaded_get(chunk["scene"]) as PackedScene
	if packed == null:
		chunk["state"] = UNLOADED
		chunk["scene"] = ""
		_loading_count -= 1
		return
	if threaded_instantiate:
		chunk["task"] = WorkerThreadPool.add_task(_build.bind(chunk, packed), false, "GOStreamer instantiate")
	else:
		var start := Time.get_ticks_usec()
		var root := packed.instantiate()
		_max_instantiate_ms = maxf(_max_instantiate_ms, float(Time.get_ticks_usec() - start) / 1000.0)
		_begin_attach(chunk, root)


## Runs on a worker thread: builds the nodes of a chunk outside the tree.
func _build(chunk: Dictionary, packed: PackedScene) -> void:
	chunk["built"] = packed.instantiate()


## Runs on a worker thread: the game's build for one cell. Writes nothing but the result.
func _build_cell(chunk: Dictionary, build: Callable, cell: Vector3i) -> void:
	var made: Variant = build.call(cell) if build.is_valid() else null
	chunk["built"] = made if made is Node else null


## The game's build for a cell, on this thread.
func _call_build(chunk: Dictionary) -> Node:
	var build: Callable = (chunk["src"] as Dictionary)["build"]
	if not build.is_valid():
		return null
	var made: Variant = build.call(chunk["cell"])
	if made is Node:
		return made
	return null


## Puts a chunk's root where it belongs now: a generated cell at its corner, everything back by the origin shifts.
func _place(chunk: Dictionary, root: Node) -> void:
	var node := root as Node3D
	if node == null:
		return
	if chunk.has("src") and bool((chunk["src"] as Dictionary)["place"]):
		var corner: Vector3 = chunk["corner"]
		node.position += corner
	node.position -= _origin_offset


func _begin_attach(chunk: Dictionary, root: Node) -> void:
	_loading_count -= 1
	if root == null:
		if chunk.has("src"):
			# An empty cell: loaded, with no node.
			chunk["node"] = null
			if chunk["wanted"]:
				_finish_chunk(chunk)
			else:
				chunk["state"] = UNLOADED
				_discard(chunk, null)
			return
		chunk["state"] = UNLOADED
		chunk["scene"] = ""
		return
	if not chunk["wanted"]:
		# Out of range again before it arrived.
		chunk["state"] = UNLOADED
		_discard(chunk, root)
		return
	_place(chunk, root)
	# The root goes into the tree empty; its children follow a slice per frame. They keep their owner (the root),
	# so %UniqueName lookups and owner work as in the scene. A root with a script of its own comes in whole, so its
	# _ready and @onready see its children.
	var children: Array[Node] = []
	if root.get_script() == null:
		for child: Node in root.get_children():
			children.append(child)
		for child: Node in children:
			root.remove_child(child)
	root.name = chunk["id"]
	chunk["node"] = root
	chunk["state"] = ATTACHING
	add_child(root)
	_attaching.append({"chunk": chunk, "children": children, "at": 0})


func _finish_chunk(chunk: Dictionary) -> void:
	chunk["state"] = LOADED
	_loads_total += 1
	var lod: Variant = chunk["lod_node"]
	if is_instance_valid(lod) and lod is Node:
		(lod as Node).queue_free()
	chunk["lod_node"] = null
	if chunk["lod_state"] == LOADED:
		chunk["lod_state"] = UNLOADED
	var quality := get_node_or_null(^"/root/GOQuality")
	if quality != null and chunk["node"] is Node:
		var bias: Variant = quality.call(&"get_value", "lod_bias")
		if bias != null and not is_equal_approx(float(bias), 1.0):
			_GOLod.apply_bias(chunk["node"], float(bias))
	chunk_loaded.emit(chunk["id"])
	if chunk.has("src"):
		cell_loaded.emit(chunk["source"], chunk["cell"])


## Takes a chunk out of the streamer whatever it is doing: its nodes go to the free queue, a load under way is
## let go of. The chunk is UNLOADED after.
func _drop_chunk(chunk: Dictionary) -> void:
	_drop_lod(chunk)
	var had_task := int(chunk["task"]) >= 0
	match int(chunk["state"]):
		LOADING:
			_loading_count -= 1
			if had_task:
				WorkerThreadPool.wait_for_task_completion(int(chunk["task"]))
				chunk["task"] = -1
			elif chunk["scene"] != "":
				_abandoned.append(chunk["scene"])
			var built: Variant = chunk["built"]
			if chunk.has("src"):
				# A build that ran gets its release; one that was waiting for the main thread never ran.
				if had_task:
					_discard(chunk, built)
			elif is_instance_valid(built) and built is Node:
				_freeing.append(built)
		ATTACHING:
			var root: Variant = chunk["node"]
			var whole := chunk.has("src") and is_instance_valid(root) and root is Node
			for job: Dictionary in _attaching:
				if job["chunk"] == chunk:
					var rest: Array[Node] = job["children"]
					for index: int in range(int(job["at"]), rest.size()):
						# A cell goes back to its release in one piece.
						if whole:
							(root as Node).add_child(rest[index])
						else:
							_freeing.append(rest[index])
			_attaching = _attaching.filter(func(job: Dictionary) -> bool: return job["chunk"] != chunk)
			if whole:
				_discard(chunk, root)
			elif is_instance_valid(root) and root is Node:
				_freeing.append(root)
		LOADED:
			_unload(chunk)
	chunk["state"] = UNLOADED
	chunk["node"] = null
	chunk["built"] = null
	chunk["wanted"] = false


func _drop_lod(chunk: Dictionary) -> void:
	if chunk["lod_state"] == LOADING:
		_lod_loading.erase(chunk)
		_abandoned.append(chunk["lod_scene"])
	var lod: Variant = chunk["lod_node"]
	if is_instance_valid(lod) and lod is Node:
		(lod as Node).queue_free()
	chunk["lod_node"] = null
	chunk["lod_state"] = UNLOADED


func _unload(chunk: Dictionary) -> void:
	var node: Variant = chunk["node"]
	chunk["node"] = null
	chunk["state"] = UNLOADED
	_unloads_total += 1
	_discard(chunk, node)
	chunk_unloaded.emit(chunk["id"])
	if chunk.has("src"):
		cell_unloaded.emit(chunk["source"], chunk["cell"])


## Lets go of a chunk's nodes: a generated cell's release gets them first and may keep them (a pool); the rest is
## taken apart a slice per frame.
func _discard(chunk: Dictionary, node: Variant) -> void:
	var valid := is_instance_valid(node) and node is Node
	if chunk.has("src"):
		var release: Callable = (chunk["src"] as Dictionary)["release"]
		if release.is_valid():
			var kept: Variant = release.call(chunk["cell"], node if valid else null)
			if kept is bool and kept:
				if valid and (node as Node).get_parent() == self:
					remove_child(node)
				return
	if valid:
		_freeing.append(node)


func _spend_budget() -> void:
	if _attaching.is_empty() and _freeing.is_empty():
		return
	var start := Time.get_ticks_usec()
	var budget := int(maxf(frame_budget_ms, 0.1) * 1000.0)
	while not _attaching.is_empty():
		var job: Dictionary = _attaching[0]
		var chunk: Dictionary = job["chunk"]
		var children: Array[Node] = job["children"]
		var root: Node = chunk["node"]
		var at: int = job["at"]
		while at < children.size():
			root.add_child(children[at])
			at += 1
			if Time.get_ticks_usec() - start >= budget:
				break
		job["at"] = at
		if at >= children.size():
			_attaching.pop_front()
			if chunk["wanted"] or not _active:
				_finish_chunk(chunk)
			else:
				chunk["node"] = null
				chunk["state"] = UNLOADED
				_discard(chunk, root)
		if Time.get_ticks_usec() - start >= budget:
			break
	# Freeing a big subtree in one go is a hitch of its own: take it apart child by child.
	while not _freeing.is_empty() and Time.get_ticks_usec() - start < budget:
		# Read as a Variant first: a node the game freed itself cannot go into a typed variable.
		var entry: Variant = _freeing[0]
		if not is_instance_valid(entry):
			_freeing.pop_front()
			continue
		var node: Node = entry
		var count := node.get_child_count()
		if count == 0:
			_freeing.pop_front()
			if node.is_inside_tree():
				node.queue_free()
			else:
				node.free()
			continue
		var child := node.get_child(count - 1)
		node.remove_child(child)
		child.free()
	_last_attach_ms = float(Time.get_ticks_usec() - start) / 1000.0
	_max_attach_ms = maxf(_max_attach_ms, _last_attach_ms)


func _notification(what: int) -> void:
	if what == NOTIFICATION_PREDELETE:
		_release()


## The streamer is being freed: wait for the worker threads and free what is not in the tree (the nodes in it go
## with the streamer). Leaving the tree is no reason: a streamer that is moved carries on where it was.
func _release() -> void:
	var all: Array = _chunks.duplicate()
	all.append_array(_cells.values())
	for chunk: Dictionary in all:
		if int(chunk["task"]) >= 0:
			WorkerThreadPool.wait_for_task_completion(int(chunk["task"]))
			chunk["task"] = -1
		var built: Variant = chunk["built"]
		if is_instance_valid(built) and built is Node:
			(built as Node).free()
		chunk["built"] = null
	for job: Dictionary in _attaching:
		var children: Array[Node] = job["children"]
		for index: int in range(int(job["at"]), children.size()):
			if is_instance_valid(children[index]):
				children[index].free()
	_attaching.clear()
	for node: Variant in _freeing:
		if is_instance_valid(node) and node is Node and not (node as Node).is_inside_tree():
			(node as Node).free()
	_freeing.clear()
