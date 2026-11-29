class_name GOOrigin
extends Node
## Floating origin. Positions are 32-bit floats: 8 km from the origin the smallest step is about a millimetre, and
## shadows, physics and animation start to jitter. GOOrigin keeps the camera (or another focus node) near 0,0,0:
## when the focus gets farther than `threshold` from the origin, the world moves back by the focus position,
## rounded to whole cells, in one physics frame.
##
## What moves: the parent's Node3D children (also those below plain Node containers), nodes in the group
## "go_origin" and nodes given to register_root(); not the ones in the group "go_origin_skip" or below one. A node in
## the group "go_origin_shift" with a shift_origin(offset) method (GOStreamer) is told instead of moved, so it keeps
## its own coordinates (not when it is in or below "go_origin_skip"). Rigid bodies keep their velocity, kinematic
## bodies (characters, platforms) do not get the jump as a velocity, world-space particles start again at their
## emitter, navigation agents keep their target, and physics interpolation is reset. Positions the game keeps itself
## (waypoints, saves, network state) are the game's: listen to origin_shifted, or keep them in world space with
## world_position() and local_position().

## The world moved back by `offset` (global space): what was at offset is at 0,0,0 now.
signal origin_shifted(offset: Vector3)

## Distance from the origin, in metres, at which the world shifts back.
@export var threshold: float = 2000.0
## A shift is a whole number of these, in metres, on each axis, so world-aligned grids, cells and textures line up
## after it. 0: shift by the exact focus position.
@export var cell_size: float = 64.0
## The node to keep near the origin. Empty: the viewport's current Camera3D.
@export var focus: NodePath = NodePath("")
## Shift up and down too (flight, space). Off: only X and Z move and only the distance on the ground plane counts,
## so heights stay what they were (sea level, height fog, a script that compares position.y with a fixed height).
@export var vertical: bool = false
## The parent's Node3D children are world roots (and the Node3D children of plain Node containers among them).
@export var auto_roots: bool = true
## Look at the focus every physics frame. Off: nothing shifts unless check() or shift() is called.
@export var enabled: bool = true
## A global shader uniform (vec3, Project Settings > Shader Globals) kept at the sum of the shifts, so world-space
## shaders (triplanar textures, noise, water) can add it back. Empty: none. A name the project does not have is not
## set (with one warning).
@export var shader_global: StringName = &""

const GROUP_ROOT := &"go_origin"
const GROUP_SKIP := &"go_origin_skip"
const GROUP_SHIFT := &"go_origin_shift"
# The bodies that move (rigid and kinematic ones) and so need their physics state put right after a shift.
const _BODY_CLASSES: Array[String] = ["RigidBody3D", "CharacterBody3D", "AnimatableBody3D", "PhysicalBone3D"]

var _offset: Vector3 = Vector3.ZERO
# Untyped, so a root that was freed can be dropped without an error.
var _registered: Array = []
# Rigid bodies that were asleep before the last shift: put back to sleep on the next physics frame.
var _sleepers: Array = []
var _moved: Array[Node3D] = []
var _told: Array[Node] = []
var _server: Object = null
var _mode_static: int = 0
var _mode_kinematic: int = 1
var _mode_rigid: int = 2
var _mode_rigid_linear: int = 3
var _state_transform: int = 0
var _state_linear: int = 1
var _state_angular: int = 2
var _state_sleeping: int = 3
var _shifts: int = 0
var _last_ms: float = 0.0
var _max_ms: float = 0.0
var _last: Dictionary = {}
# The shader_global the warning about a missing global was given for (once per name).
var _warned_global: StringName = &""


func _ready() -> void:
	# The physics server and its enums by name: the body state calls below go straight to the server.
	if Engine.has_singleton(&"PhysicsServer3D"):
		_server = Engine.get_singleton(&"PhysicsServer3D")
	_mode_static = _server_constant(&"BODY_MODE_STATIC", 0)
	_mode_kinematic = _server_constant(&"BODY_MODE_KINEMATIC", 1)
	_mode_rigid = _server_constant(&"BODY_MODE_RIGID", 2)
	_mode_rigid_linear = _server_constant(&"BODY_MODE_RIGID_LINEAR", 3)
	_state_transform = _server_constant(&"BODY_STATE_TRANSFORM", 0)
	_state_linear = _server_constant(&"BODY_STATE_LINEAR_VELOCITY", 1)
	_state_angular = _server_constant(&"BODY_STATE_ANGULAR_VELOCITY", 2)
	_state_sleeping = _server_constant(&"BODY_STATE_SLEEPING", 3)


func _server_constant(constant: StringName, fallback: int) -> int:
	if ClassDB.class_has_integer_constant(&"PhysicsServer3D", constant):
		return ClassDB.class_get_integer_constant(&"PhysicsServer3D", constant)
	return fallback


func _physics_process(_delta: float) -> void:
	_restore_sleep()
	if enabled:
		check()


## Shifts the world when the focus is farther than threshold from the origin. True when it shifted.
func check() -> bool:
	var node := _focus_node()
	if node == null or not node.is_inside_tree():
		return false
	var at := node.global_position
	if not vertical:
		at.y = 0.0
	if at.length() <= threshold:
		return false
	var offset := Vector3(_snap(at.x), _snap(at.y), _snap(at.z))
	if offset == Vector3.ZERO:
		return false
	shift(offset)
	return true


## To the nearest whole cell, half a cell toward zero: an axis the focus is not far along stays where it is.
func _snap(value: float) -> float:
	if cell_size <= 0.0:
		return value
	var cells := value / cell_size
	return signf(cells) * ceilf(absf(cells) - 0.5) * cell_size


## Moves the world back by `offset` (global space) now. Call it from _physics_process (check() does), so bodies
## and physics interpolation see one clean step.
func shift(offset: Vector3) -> void:
	if offset == Vector3.ZERO or not is_inside_tree():
		return
	var start := Time.get_ticks_usec()
	_find_roots()
	var bases: Array[Node] = []
	bases.append_array(_moved)
	bases.append_array(_told)
	var base_set: Dictionary = {}
	for node: Node in bases:
		base_set[node] = true
	# Everything that has to be put right afterwards, as it is before anything moves. One search per class from the
	# parent (and from each root outside it), not one per root: a flat world has thousands of them.
	var watched: Array[Dictionary] = []
	var seen: Dictionary = {}
	var agents: Array[Node] = []
	var parent := get_parent()
	var tops: Array[Node] = []
	if parent != null:
		tops.append(parent)
	for node: Node in bases:
		var kind := _kind(node)
		if kind != "":
			_watch(node, kind, watched, seen)
		if parent == null or not parent.is_ancestor_of(node):
			tops.append(node)
	for top: Node in tops:
		for type: String in ["PhysicsBody3D", "GPUParticles3D", "CPUParticles3D"]:
			for node: Node in top.find_children("", type, true, false):
				var kind := _kind(node)
				if kind != "" and _under(node, base_set):
					_watch(node, kind, watched, seen)
		for agent: Node in top.find_children("", "NavigationAgent3D", true, false):
			if _under(agent, base_set):
				agents.append(agent)
	var focus_node := _focus_node()
	if focus_node != null:
		_watch(focus_node, _kind(focus_node), watched, seen)
	var viewport := get_viewport()
	var camera: Camera3D = viewport.get_camera_3d() if viewport != null else null
	if camera != null:
		_watch(camera, _kind(camera), watched, seen)

	for root: Node3D in _moved:
		var target := root.global_transform
		target.origin -= offset
		_put(root, target)
	for node: Node in _told:
		node.call(&"shift_origin", offset)

	# What did not come along (top_level, below a plain Node, a platform that syncs to physics, a focus outside the
	# roots) is put where it belongs, parents first; then the bodies' physics state is put right.
	watched.sort_custom(func(a: Dictionary, b: Dictionary) -> bool: return int(a["depth"]) < int(b["depth"]))
	var placed: Array[Node3D] = []
	var rigid := 0
	var kinematic := 0
	var particles := 0
	for entry: Dictionary in watched:
		var node: Node3D = entry["node"]
		var target: Transform3D = entry["before"]
		target.origin -= offset
		if node.global_position.distance_to(target.origin) > maxf(offset.length() * 0.25, 0.001):
			_put(node, target)
			placed.append(node)
		var kind: String = entry["kind"]
		if kind == "body" and entry.has("mode"):
			# Told now, not when the scene tree passes the move on, so the order is ours: a body the tree tells
			# later with the same transform is not moved again.
			var now := node.global_transform
			var rid: RID = entry["rid"]
			var mode: int = entry["mode"]
			if mode == _mode_kinematic:
				# A kinematic body that is moved gets the move as its velocity for a step (and pushes what it
				# touches that hard). As a static body for a moment, it is placed instead.
				_server.call(&"body_set_mode", rid, _mode_static)
				_server.call(&"body_set_state", rid, _state_transform, now)
				_server.call(&"body_set_mode", rid, _mode_kinematic)
				_server.call(&"body_set_state", rid, _state_transform, now)
				if &"constant_linear_velocity" in node:
					_server.call(&"body_set_state", rid, _state_linear, node.get(&"constant_linear_velocity"))
					_server.call(&"body_set_state", rid, _state_angular, node.get(&"constant_angular_velocity"))
				kinematic += 1
			elif mode == _mode_rigid or mode == _mode_rigid_linear:
				_server.call(&"body_set_state", rid, _state_transform, now)
				if entry["sleeping"]:
					_sleepers.append(node)
				else:
					_server.call(&"body_set_state", rid, _state_linear, entry["linear"])
					_server.call(&"body_set_state", rid, _state_angular, entry["angular"])
				rigid += 1
		elif kind == "particles" and _restart_world_particles(node):
			particles += 1
	var steered := 0
	for agent: Node in agents:
		# A navigation target is a world position; an agent that has arrived (or never had one) is left alone.
		if is_instance_valid(agent) and not bool(agent.call(&"is_navigation_finished")):
			var goal: Vector3 = agent.get(&"target_position")
			agent.set(&"target_position", goal - offset)
			steered += 1
	for node: Node in bases:
		node.reset_physics_interpolation()
	for node: Node3D in placed:
		node.reset_physics_interpolation()

	_offset += offset
	if _has_shader_global():
		RenderingServer.global_shader_parameter_set(shader_global, _offset)
	_shifts += 1
	_last_ms = float(Time.get_ticks_usec() - start) / 1000.0
	_max_ms = maxf(_max_ms, _last_ms)
	_last = {"roots": _moved.size(), "told": _told.size(), "placed": placed.size(), "bodies": rigid,
			"kinematic": kinematic, "particles": particles, "agents": steered}
	origin_shifted.emit(offset)


## The sum of the shifts so far (global space): world position = position now + this.
func get_origin_offset() -> Vector3:
	return _offset


## A position now as a position in the world as if the origin had never moved (for saves and the network).
func world_position(point: Vector3) -> Vector3:
	return point + _offset


## A world position (as world_position() gives it) as a position now.
func local_position(point: Vector3) -> Vector3:
	return point - _offset


## Also moves this node with the world (one that is not below the parent, or one auto_roots does not see).
func register_root(node: Node3D) -> void:
	if node != null and not _registered.has(node):
		_registered.append(node)


func unregister_root(node: Node3D) -> void:
	_registered.erase(node)


## What the next shift moves, and the nodes it tells (GOStreamer), as the tree is now.
func get_roots() -> Array[Node]:
	_find_roots()
	var out: Array[Node] = []
	out.append_array(_moved)
	out.append_array(_told)
	return out


## shifts, offset, last_shift_ms, max_shift_ms, and what the last shift handled (roots, told, placed, bodies,
## kinematic, particles, agents).
func get_stats() -> Dictionary:
	return {"shifts": _shifts, "offset": [_offset.x, _offset.y, _offset.z], "last_shift_ms": _last_ms,
			"max_shift_ms": _max_ms, "last": _last.duplicate()}


## True when shader_global names a global shader uniform of the project: Project Settings > Shader Globals, which
## the engine loads at start (shader_globals/<name>). Not RenderingServer.global_shader_parameter_get_list(): outside
## the editor it only prints an error and returns nothing (material_storage.cpp, Godot 4.3 to 4.7).
func _has_shader_global() -> bool:
	if shader_global == &"":
		return false
	if ProjectSettings.has_setting("shader_globals/" + str(shader_global)):
		return true
	if _warned_global != shader_global:
		_warned_global = shader_global
		push_warning("GOOrigin: shader_global \"%s\" is not in Project Settings > Shader Globals, so it is not set" % shader_global)
	return false


func _focus_node() -> Node3D:
	if not focus.is_empty():
		var node := get_node_or_null(focus) as Node3D
		if node != null:
			return node
	var viewport := get_viewport()
	if viewport == null:
		return null
	return viewport.get_camera_3d()


## Works out _moved (roots to move) and _told (nodes with shift_origin). A node that moves with another one is
## left to it: moved twice it would end up two offsets back.
func _find_roots() -> void:
	_moved.clear()
	_told.clear()
	_registered = _registered.filter(func(entry: Variant) -> bool: return is_instance_valid(entry))
	var candidates: Array[Node3D] = []
	var parent := get_parent()
	if auto_roots and parent != null:
		_collect(parent, candidates)
	for entry: Variant in _registered:
		if is_instance_valid(entry) and entry is Node3D and (entry as Node3D).is_inside_tree():
			candidates.append(entry as Node3D)
	var shifters: Array[Node] = []
	if is_inside_tree():
		for node: Node in get_tree().get_nodes_in_group(GROUP_ROOT):
			if node is Node3D and not _skipped(node, parent):
				candidates.append(node as Node3D)
		# Only the streamers of this world (not one in a SubViewport elsewhere), and not one that is skipped.
		for node: Node in get_tree().get_nodes_in_group(GROUP_SHIFT):
			if node.has_method(&"shift_origin") and parent != null and parent.is_ancestor_of(node) and not _skipped(node, parent):
				shifters.append(node)
	var all: Dictionary = {}
	for node: Node3D in candidates:
		all[node] = true
	for node: Node in shifters:
		all[node] = true
	var done: Dictionary = {}
	for node: Node3D in candidates:
		if done.has(node) or _follows(node, all):
			continue
		done[node] = true
		if node.has_method(&"shift_origin"):
			_told.append(node)
		else:
			_moved.append(node)
	for node: Node in shifters:
		if not done.has(node) and not _follows(node, all):
			done[node] = true
			_told.append(node)


## True when `node`, or a node above it below `top` (`top` itself is not looked at), is in the group go_origin_skip:
## that node stays where it is with everything below it. Without `top` (null) up to the root.
func _skipped(node: Node, top: Node) -> bool:
	var at: Node = node
	while at != null and at != top:
		if at.is_in_group(GROUP_SKIP):
			return true
		at = at.get_parent()
	return false


## The parent's Node3D children, and those of plain Node containers among them (an "Enemies" Node).
func _collect(parent: Node, out: Array[Node3D]) -> void:
	for child: Node in parent.get_children():
		if child == self or child.is_in_group(GROUP_SKIP):
			continue
		if child is Node3D:
			out.append(child as Node3D)
		elif child.get_class() == "Node":
			_collect(child, out)


## True when moving one of `all` moves `node` too: it is below it, with nothing in between that is top_level or
## not a Node3D. A shift_origin node moves its top_level children as well.
func _follows(node: Node, all: Dictionary) -> bool:
	var at: Node = node
	while at != null:
		var up := at.get_parent()
		if up == null:
			return false
		var at_3d := at as Node3D
		if all.has(up):
			return at_3d != null and (not at_3d.top_level or up.has_method(&"shift_origin"))
		if at_3d == null or at_3d.top_level:
			return false
		at = up
	return false


## "body" for a body that moves, "particles" for a particle system, "" for anything else.
func _kind(node: Node) -> String:
	if node is GPUParticles3D or node is CPUParticles3D:
		return "particles"
	for type: String in _BODY_CLASSES:
		if node.is_class(type):
			return "body"
	return ""


## True when `node` is one of `bases` or below one.
func _under(node: Node, bases: Dictionary) -> bool:
	var at: Node = node
	while at != null:
		if bases.has(at):
			return true
		at = at.get_parent()
	return false


## Notes a node to put right after the shift, with its global transform now, how deep it is in the tree and, for a
## body, its physics state.
func _watch(node: Node, kind: String, watched: Array[Dictionary], seen: Dictionary) -> void:
	var node_3d := node as Node3D
	if node_3d == null or seen.has(node_3d):
		return
	seen[node_3d] = true
	var entry := {"node": node_3d, "kind": kind, "before": node_3d.global_transform, "depth": _depth(node_3d)}
	if kind == "body" and _server != null and node_3d is CollisionObject3D:
		var rid := (node_3d as CollisionObject3D).get_rid()
		var mode := int(_server.call(&"body_get_mode", rid))
		entry["rid"] = rid
		entry["mode"] = mode
		if mode == _mode_rigid or mode == _mode_rigid_linear:
			entry["sleeping"] = bool(_server.call(&"body_get_state", rid, _state_sleeping))
			entry["linear"] = _server.call(&"body_get_state", rid, _state_linear)
			entry["angular"] = _server.call(&"body_get_state", rid, _state_angular)
	watched.append(entry)


func _depth(node: Node) -> int:
	var depth := 0
	var at := node.get_parent()
	while at != null:
		depth += 1
		at = at.get_parent()
	return depth


## Puts a node at `target` (global). An AnimatableBody3D that syncs to physics would put itself back where its body
## was: not while it is placed.
func _put(node: Node3D, target: Transform3D) -> void:
	var synced := node.is_class("AnimatableBody3D") and node.is_local_transform_notification_enabled()
	if synced:
		node.set_notify_local_transform(false)
	node.global_transform = target
	if synced:
		node.set_notify_local_transform(true)


## A world-space particle system keeps its particles in world coordinates, so the ones in the air stay behind.
## One that keeps emitting starts its cycle again at the emitter; a one-shot or a stopped one is left to finish.
func _restart_world_particles(node: Node3D) -> bool:
	if node is GPUParticles3D:
		var gpu := node as GPUParticles3D
		if not gpu.local_coords and gpu.emitting and not gpu.one_shot:
			gpu.restart()
			return true
	elif node is CPUParticles3D:
		var cpu := node as CPUParticles3D
		if not cpu.local_coords and cpu.emitting and not cpu.one_shot:
			cpu.restart()
			return true
	return false


## The rigid bodies that slept before the last shift and that moving woke up: back to sleep when they are still at
## rest (Godot Physics wakes a body it moves; Jolt does not).
func _restore_sleep() -> void:
	if _sleepers.is_empty():
		return
	var bodies := _sleepers.duplicate()
	_sleepers.clear()
	if _server == null:
		return
	var linear := float(ProjectSettings.get_setting("physics/3d/sleep_threshold_linear", 0.1))
	var angular := float(ProjectSettings.get_setting("physics/3d/sleep_threshold_angular", 0.14))
	for entry: Variant in bodies:
		if not is_instance_valid(entry):
			continue
		var body := entry as CollisionObject3D
		if body == null or not body.is_inside_tree():
			continue
		var rid := body.get_rid()
		var mode := int(_server.call(&"body_get_mode", rid))
		if mode != _mode_rigid and mode != _mode_rigid_linear:
			continue
		if bool(_server.call(&"body_get_state", rid, _state_sleeping)):
			continue
		var velocity: Vector3 = _server.call(&"body_get_state", rid, _state_linear)
		var spin: Vector3 = _server.call(&"body_get_state", rid, _state_angular)
		if velocity.length() <= linear and spin.length() <= angular:
			_server.call(&"body_set_state", rid, _state_sleeping, true)
