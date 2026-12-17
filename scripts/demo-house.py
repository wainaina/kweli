# Fictional 3-bedroom bungalow for Kweli's demo single listing: a .glb for the 3D map and walk-through,
# and four rendered JPEG pictures. Run: blender -b --factory-startup --python scripts/demo-house.py -- public/tours
import bpy, math, sys, os
from mathutils import Vector

out = sys.argv[sys.argv.index('--') + 1]
os.makedirs(out, exist_ok=True)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene

def mat(name, rgb, rough=0.8):
    m = bpy.data.materials.new(name)
    m.use_nodes = True
    b = m.node_tree.nodes['Principled BSDF']
    b.inputs['Base Color'].default_value = (*rgb, 1)
    b.inputs['Roughness'].default_value = rough
    return m

M = {
    'wall': mat('Plaster', (0.86, 0.80, 0.68)),
    'inner': mat('Inner plaster', (0.93, 0.91, 0.86)),
    'roof': mat('Roof tiles', (0.55, 0.20, 0.12)),
    'floor': mat('Floor', (0.62, 0.45, 0.30), 0.5),
    'glass': mat('Glass', (0.18, 0.26, 0.32), 0.05),
    'door': mat('Door', (0.30, 0.18, 0.10)),
    'lawn': mat('Lawn', (0.20, 0.42, 0.14)),
    'paving': mat('Paving', (0.55, 0.54, 0.50)),
    'garden_wall': mat('Garden wall', (0.75, 0.70, 0.60)),
    'sofa': mat('Sofa', (0.20, 0.30, 0.45)),
    'wood': mat('Wood', (0.40, 0.26, 0.15), 0.6),
    'bed': mat('Bedding', (0.90, 0.88, 0.82)),
    'counter': mat('Worktop', (0.25, 0.25, 0.27), 0.3),
    'rug': mat('Rug', (0.55, 0.30, 0.18)),
    'pillow': mat('Pillows', (0.95, 0.95, 0.95)),
    'soil': mat('Murram', (0.48, 0.28, 0.17)),
}

def box(name, x0, y0, z0, x1, y1, z1, m, parent=None):
    """An axis-aligned box from corner to corner (metres, Blender Z up)."""
    bpy.ops.mesh.primitive_cube_add(size=1, location=((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2))
    o = bpy.context.object
    o.name = name
    o.scale = (abs(x1 - x0), abs(y1 - y0), abs(z1 - z0))
    bpy.ops.object.transform_apply(scale=True)
    o.data.materials.append(M[m])
    if parent: o.parent = parent
    return o

def group(name):
    e = bpy.data.objects.new(name, None)
    scene.collection.objects.link(e)
    return e

# House: 14 m (x) by 10 m (y), front (door) facing -y, walls 3 m high, 0.2 m thick, floor slab 0.3 m.
W, D, H, T, F = 14.0, 10.0, 3.0, 0.2, 0.3
x0, y0 = -W / 2, -D / 2
house = group('House')
box('Floor slab', x0, y0, 0, x0 + W, y0 + D, F, 'floor', house)
top = F + H

def wall_x(name, y, xa, xb, openings, m='wall'):
    """A wall along x at y, with openings [(x_from, x_to, z_from, z_to, kind)]."""
    cuts = sorted(openings)
    xs = xa
    for (a, b, za, zb, kind) in cuts:
        if a > xs: box(f'{name} {len(name)}{a:.0f}', xs, y - T / 2, F, a, y + T / 2, top, m, house)
        if za > F: box(f'{name} sill {a:.1f}', a, y - T / 2, F, b, y + T / 2, za, m, house)
        box(f'{name} lintel {a:.1f}', a, y - T / 2, zb, b, y + T / 2, top, m, house)
        if kind == 'window': box(f'{name} window {a:.1f}', a, y - 0.03, za, b, y + 0.03, zb, 'glass', house)
        xs = b
    if xs < xb: box(f'{name} end', xs, y - T / 2, F, xb, y + T / 2, top, m, house)

def wall_y(name, x, ya, yb, openings, m='wall'):
    cuts = sorted(openings)
    ys = ya
    for (a, b, za, zb, kind) in cuts:
        if a > ys: box(f'{name} {a:.1f}', x - T / 2, ys, F, x + T / 2, a, top, m, house)
        if za > F: box(f'{name} sill {a:.1f}', x - T / 2, a, F, x + T / 2, b, za, m, house)
        box(f'{name} lintel {a:.1f}', x - T / 2, a, zb, x + T / 2, b, top, m, house)
        if kind == 'window': box(f'{name} window {a:.1f}', x - 0.03, a, za, x + 0.03, b, zb, 'glass', house)
        ys = b
    if ys < yb: box(f'{name} end', x - T / 2, ys, F, x + T / 2, yb, top, m, house)

win = lambda a, b: (a, b, F + 0.9, F + 2.3, 'window')
door = lambda a, b: (a, b, F, F + 2.2, 'door')
# Outside walls. Front: living room windows (left), front door, bedroom 1 window (right).
wall_x('Front wall', y0, x0, x0 + W, [win(-6.2, -3.8), door(-2.8, -1.8), win(2.4, 4.8)])
box('Front door', -2.8, y0 - 0.06, F, -1.8, y0 + 0.02, F + 2.2, 'door', house)
wall_x('Back wall', y0 + D, x0, x0 + W, [win(-5.2, -3.6), win(-1.6, -0.2), win(1.4, 2.8), win(4.2, 5.6)])
wall_y('Left wall', x0, y0, y0 + D, [win(-3.6, -1.4), win(1.2, 3.0)])
wall_y('Right wall', x0 + W, y0, y0 + D, [win(-3.6, -1.8), win(1.4, 3.2)])
# Inside: a corridor at y in [-0.5, 0.7] from x -1 to the right; living/dining on the left, kitchen behind it,
# bedrooms 1 (front right) and 2, 3 (back), bathroom between them.
wall_y('Hall wall', -1.0, y0, y0 + D, [door(-0.4, 0.6)], 'inner')
wall_x('Living kitchen wall', 0.6, x0, -1.0, [door(-3.0, -1.8)], 'inner')
wall_x('Corridor front wall', -0.5, -1.0, x0 + W, [door(1.0, 1.9)], 'inner')
wall_x('Corridor back wall', 0.7, -1.0, x0 + W, [door(0.0, 0.9), door(3.0, 3.9), door(5.4, 6.3)], 'inner')
wall_y('Bedroom 2 wall', 2.4, 0.7, y0 + D, [], 'inner')
wall_y('Bathroom wall', 4.9, 0.7, y0 + D, [], 'inner')
# Hip roof with a 0.6 m overhang: a pyramid stretched over the house.
roof = group('Roof')
o = 0.6
# A hip roof: eaves rectangle at the wall top, a ridge along x, pitched 2.2 m.
ex, ey, rz, rh = W / 2 + o, D / 2 + o, top + 0.05, 2.2
ridge = ex - ey
verts = [(-ex, -ey, rz), (ex, -ey, rz), (ex, ey, rz), (-ex, ey, rz), (-ridge, 0, rz + rh), (ridge, 0, rz + rh)]
faces = [(0, 1, 5, 4), (2, 3, 4, 5), (1, 2, 5), (3, 0, 4), (3, 2, 1, 0)]
mesh = bpy.data.meshes.new('Roof tiles')
mesh.from_pydata(verts, [], faces)
mesh.update()
r = bpy.data.objects.new('Roof tiles', mesh)
scene.collection.objects.link(r)
r.data.materials.append(M['roof'])
r.parent = roof
box('Ceiling', x0, y0, top, x0 + W, y0 + D, top + 0.05, 'inner', roof)

# Furniture, so the rooms read as rooms.
furn = group('Furniture')
box('Sofa seat', -6.6, -4.2, F, -4.4, -3.3, F + 0.45, 'sofa', furn)
box('Sofa back', -6.6, -4.4, F, -4.4, -4.15, F + 0.9, 'sofa', furn)
box('Sofa arm left', -6.8, -4.4, F, -6.6, -3.3, F + 0.65, 'sofa', furn)
box('Sofa arm right', -4.4, -4.4, F, -4.2, -3.3, F + 0.65, 'sofa', furn)
box('Rug', -6.5, -3.1, F, -4.3, -1.5, F + 0.01, 'rug', furn)
box('Coffee table', -6.0, -2.6, F, -4.9, -1.9, F + 0.45, 'wood', furn)
box('Dining table', -3.4, -2.8, F + 0.70, -1.9, -1.8, F + 0.75, 'wood', furn)
for (lx, ly) in [(-3.35, -2.75), (-1.95, -2.75), (-3.35, -1.85), (-1.95, -1.85)]:
    box(f'Table leg {lx}{ly}', lx - 0.03, ly - 0.03, F, lx + 0.03, ly + 0.03, F + 0.70, 'wood', furn)
for cx in (-3.0, -2.3):
    box(f'Chair {cx}', cx - 0.2, -3.3, F, cx + 0.2, -2.9, F + 0.45, 'wood', furn)
    box(f'Chair back {cx}', cx - 0.2, -3.35, F, cx + 0.2, -3.28, F + 0.95, 'wood', furn)
box('Kitchen worktop', x0 + 0.2, 3.6, F, -1.2, 4.8, F + 0.9, 'counter', furn)
box('Bed 1 frame', 4.6, -4.6, F, 6.4, -2.6, F + 0.3, 'wood', furn)
box('Bed 1 mattress', 4.6+0.05, -4.6+0.05, F + 0.3, 6.4-0.05, -2.6-0.05, F + 0.55, 'bed', furn)
box('Bed 1 headboard', 4.6, -4.6-0.08, F, 6.4, -4.6, F + 1.1, 'wood', furn)
box('Bed 1 pillows', 4.6+0.15, -4.6+0.1, F + 0.55, 6.4-0.15, -4.6+0.5, F + 0.7, 'pillow', furn)
box('Bed 1 throw', 4.6+0.05, -2.6-0.7, F + 0.55, 6.4-0.05, -2.6-0.05, F + 0.58, 'sofa', furn)
box('Bed 2 frame', 0.2, 3.0, F, 1.8, 4.8, F + 0.3, 'wood', furn)
box('Bed 2 mattress', 0.2+0.05, 3.0+0.05, F + 0.3, 1.8-0.05, 4.8-0.05, F + 0.55, 'bed', furn)
box('Bed 2 headboard', 0.2, 4.8, F, 1.8, 4.8+0.08, F + 1.1, 'wood', furn)
box('Bed 2 pillows', 0.2+0.15, 4.8-0.5, F + 0.55, 1.8-0.15, 4.8-0.1, F + 0.7, 'pillow', furn)
box('Bed 3 frame', 5.2, 3.0, F, 6.8, 4.8, F + 0.3, 'wood', furn)
box('Bed 3 mattress', 5.2+0.05, 3.0+0.05, F + 0.3, 6.8-0.05, 4.8-0.05, F + 0.55, 'bed', furn)
box('Bed 3 headboard', 5.2, 4.8, F, 6.8, 4.8+0.08, F + 1.1, 'wood', furn)
box('Bed 3 pillows', 5.2+0.15, 4.8-0.5, F + 0.55, 6.8-0.15, 4.8-0.1, F + 0.7, 'pillow', furn)

# The plot: 24 m by 22 m of lawn, a low garden wall with a gate gap, a paved drive and path.
site = group('Garden')
PX, PY = 12.0, 11.0
box('Lawn', -PX, -PY, -0.05, PX, PY, 0, 'lawn', site)
box('Driveway', -3.9, -PY, 0, -0.7, y0, 0.02, 'paving', site)
for (n, a, b, c, d) in [('Garden wall back', -PX, PY - 0.2, PX, PY), ('Garden wall left', -PX, -PY, -PX + 0.2, PY),
                        ('Garden wall right', PX - 0.2, -PY, PX, PY), ('Garden wall front left', -PX, -PY, -3.9, -PY + 0.2),
                        ('Garden wall front right', -0.7, -PY, PX, -PY + 0.2)]:
    box(n, a, b, 0, c, d, 1.4, 'garden_wall', site)

# Export: binary glTF, Y up, metres. Node names are the object names.
bpy.ops.export_scene.gltf(filepath=os.path.join(out, 'demo-house.glb'), export_format='GLB', export_yup=True, export_apply=True)

# Renders. Red murram ground round the plot (only in the pictures: the map has its own ground).
box('Ground', -150, -150, -0.12, 150, 150, -0.06, 'soil')
world = bpy.data.worlds.new('Sky')
scene.world = world
world.use_nodes = True
sky = world.node_tree.nodes.new('ShaderNodeTexSky')
try: sky.sky_type = 'NISHITA'
except Exception: pass
world.node_tree.links.new(sky.outputs[0], world.node_tree.nodes['Background'].inputs[0])
bpy.ops.object.light_add(type='SUN', rotation=(math.radians(50), math.radians(10), math.radians(-35)))
bpy.context.object.data.energy = 2.2
world.node_tree.nodes['Background'].inputs[1].default_value = 0.35
scene.render.engine = 'CYCLES'
scene.cycles.samples = 48
scene.cycles.use_denoising = True
scene.render.resolution_x, scene.render.resolution_y = 1280, 800
scene.render.image_settings.file_format = 'JPEG'
scene.render.image_settings.quality = 82
scene.view_settings.exposure = -0.6
scene.view_settings.look = 'None'
scene.view_settings.view_transform = 'Filmic' if 'Filmic' in [i.identifier for i in scene.view_settings.bl_rna.properties['view_transform'].enum_items] else 'AgX'

def shoot(name, loc, look, lens=24, lights=()):
    cam = bpy.data.objects.new(name, bpy.data.cameras.new(name))
    scene.collection.objects.link(cam)
    cam.location = loc
    cam.data.lens = lens
    cam.rotation_euler = (Vector(look) - Vector(loc)).to_track_quat('-Z', 'Y').to_euler()
    made = []
    for (p, e) in lights:
        bpy.ops.object.light_add(type='POINT', location=p)
        bpy.context.object.data.energy = e
        bpy.context.object.data.shadow_soft_size = 1.0
        made.append(bpy.context.object)
    scene.camera = cam
    scene.render.filepath = os.path.join(out, f'demo-house-{name}.jpg')
    bpy.ops.render.render(write_still=True)
    for l in made: bpy.data.objects.remove(l)

shoot('front', (6.5, -17.5, 4.2), (-1.0, -2.0, 1.8), 26)
shoot('garden', (-10.5, 17.0, 4.0), (0, 0, 1.6), 26)
shoot('living', (-1.6, -0.2, 1.7), (-6.2, -3.8, 1.0), 16, [((-4.5, -2.5, 3.0), 400), ((-2.5, -0.5, 3.0), 200)])
shoot('bedroom', (6.6, -0.9, 1.7), (4.6, -4.2, 0.6), 16, [((5.2, -2.6, 3.0), 350)])
print('DONE', sorted(os.listdir(out)))
