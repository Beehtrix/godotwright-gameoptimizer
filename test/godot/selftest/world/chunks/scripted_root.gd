extends Node3D
# A chunk root with a script of its own: GOStreamer adds it in one piece, so _ready and @onready see its children.

@onready var door: Node3D = get_node_or_null(^"%Door")
var children_at_ready := -1


func _ready() -> void:
	children_at_ready = get_child_count()
