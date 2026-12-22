var C = charIDToTypeID;
var S = stringIDToTypeID;
var SRGB = "sRGB IEC61966-2.1";

function stringify(value) {
    if (value === null || typeof value === "undefined") return "null";
    if (typeof value === "string") {
        return '"' + value.replace(/["\\\x00-\x1f]/g, function (character) {
            if (character === '"' || character === "\\") return "\\" + character;
            return "\\u" + ("0000" + character.charCodeAt(0).toString(16)).slice(-4);
        }) + '"';
    }
    if (typeof value !== "object") return String(value);
    var parts = [];
    if (value instanceof Array) {
        for (var i = 0; i < value.length; i++) parts.push(stringify(value[i]));
        return "[" + parts.join(",") + "]";
    }
    for (var key in value) {
        if (value.hasOwnProperty(key)) parts.push(stringify(key) + ":" + stringify(value[key]));
    }
    return "{" + parts.join(",") + "}";
}

function fail(code, message) {
    var error = new Error(message);
    error.code = code;
    throw error;
}

function px(value) { return Number(value.as("px")); }

function bounds(values) {
    var x = Math.floor(px(values[0]));
    var y = Math.floor(px(values[1]));
    var width = Math.ceil(px(values[2])) - x;
    var height = Math.ceil(px(values[3])) - y;
    return { x: x, y: y, width: width, height: height };
}

function activeId(type) {
    var ref = new ActionReference();
    ref.putEnumerated(S(type), C("Ordn"), C("Trgt"));
    return executeActionGet(ref).getInteger(S(type + "ID"));
}

function selectionBounds(doc) {
    try { return bounds(doc.selection.bounds); }
    catch (_) { return null; }
}

function snapshot(doc) {
    var layer = doc.activeLayer;
    var depth = String(doc.bitsPerChannel);
    var bits = 8;
    if (depth === "BitsPerChannelType.SIXTEEN") bits = 16;
    if (depth === "BitsPerChannelType.THIRTYTWO") bits = 32;
    return {
        id: activeId("document"),
        name: doc.name,
        width: px(doc.width),
        height: px(doc.height),
        layerIds: [activeId("layer")],
        selection: selectionBounds(doc),
        activeLayerBounds: bounds(layer.bounds),
        rgb: doc.mode === DocumentMode.RGB,
        depth: bits
    };
}

function intersection(area, document) {
    var x = Math.max(0, area.x);
    var y = Math.max(0, area.y);
    var right = Math.min(document.width, area.x + area.width);
    var bottom = Math.min(document.height, area.y + area.height);
    if (right <= x || bottom <= y) fail("PS_BOUNDS", "当前取图范围没有可用像素。");
    return { x: x, y: y, width: right - x, height: bottom - y };
}

function crop(doc, area) {
    if (area.x === 0 && area.y === 0 &&
        area.width === px(doc.width) && area.height === px(doc.height)) return;
    doc.crop([area.x, area.y, area.x + area.width, area.y + area.height]);
}

function normalize(doc, keep16) {
    if (doc.mode !== DocumentMode.RGB) doc.changeMode(ChangeMode.RGB);
    var profile = "";
    try { profile = doc.colorProfileName; } catch (_) {}
    if (profile && profile !== SRGB) doc.convertProfile(SRGB, Intent.RELATIVECOLORIMETRIC, true, false);
    if (String(doc.bitsPerChannel) === "BitsPerChannelType.THIRTYTWO")
        fail("PS_DEPTH", "桌面版 Photoshop 联动目前支持 8 位和 16 位文档。");
    if (!keep16) doc.bitsPerChannel = BitsPerChannelType.EIGHT;
}

function png(doc, path) {
    var options = new PNGSaveOptions();
    options.interlaced = false;
    doc.saveAs(new File(path), options, true, Extension.LOWERCASE);
}

function fill(doc, gray) {
    var color = new SolidColor();
    color.rgb.red = color.rgb.green = color.rgb.blue = gray;
    doc.selection.fill(color, ColorBlendMode.NORMAL, 100, false);
}

function keepOnly(layer) {
    var branch = layer;
    while (branch && branch.typename !== "Document") {
        var siblings = branch.parent.layers;
        for (var i = 0; i < siblings.length; i++)
            siblings[i].visible = siblings[i] === branch || siblings[i].id === branch.id;
        branch.visible = true;
        branch = branch.parent;
    }
}

function transferMask(copy, fromLayer) {
    var command = new ActionDescriptor();
    var selection = new ActionReference();
    if (fromLayer) selection.putEnumerated(C("Chnl"), C("Chnl"), C("Msk "));
    else selection.putProperty(C("Chnl"), C("fsel"));
    command.putReference(C("null"), selection);
    var destination = new ActionReference();
    destination.putName(C("Dcmn"), copy.name);
    command.putReference(C("T   "), destination);
    var name = "Comfdex Mask " + new Date().getTime();
    command.putString(C("Nm  "), name);
    try { executeAction(C("Dplc"), command, DialogModes.NO); }
    catch (_) {
        fail("PS_MASK", fromLayer
            ? "无法读取当前图层的像素蒙版，请检查该图层是否有蒙版。"
            : "无法读取 Photoshop 选区遮罩。");
    }
    return name;
}

function capture(config) {
    if (!app.documents.length) fail("PS_DOCUMENT", "请先打开 Photoshop 文档。");
    var original = app.activeDocument;
    var source = snapshot(original);
    var full = { x: 0, y: 0, width: source.width, height: source.height };
    if (config.requireSelection && !source.selection)
        fail("PS_SELECTION", "请先在 Photoshop 框选要处理的区域。");
    var options = config.options;
    var selected = source.selection || full;
    if (options.range === "layer" || (options.range === "auto" && options.kind === "layer"))
        selected = source.activeLayerBounds;
    if (options.range === "document" || (options.range === "auto" && options.kind === "document"))
        selected = full;
    var area = config.area || intersection(selected, source);
    if (area.width * area.height > 100000000)
        fail("PS_BOUNDS", "取图范围超过 1 亿像素，请缩小选区。");
    var targetPath = options.kind === "layer" && config.layerId ? layerPath(original, config.layerId) : null;
    var copy;
    try {
        copy = original.duplicate("Comfdex Pixel Transfer " + new Date().getTime(), options.kind !== "layer");
        var fromLayer = options.mask === "layer-mask";
        var alpha;
        if (fromLayer || (options.mask === "selection" && source.selection)) {
            app.activeDocument = original;
            var channel = transferMask(copy, fromLayer);
            app.activeDocument = copy;
            alpha = copy.channels.getByName(channel);
            copy.activeChannels = copy.componentChannels;
        }
        app.activeDocument = copy;
        if (options.kind === "layer") {
            var target = targetPath ? atPath(copy, targetPath) : copy.activeLayer;
            keepOnly(target);
            if (targetPath && target.typename === "ArtLayer" && target.grouped) target.grouped = false;
        }
        normalize(copy, config.keep16);
        crop(copy, area);
        png(copy, config.image);
        if (alpha) {
            copy.activeChannels = copy.componentChannels;
            var maskLayer = copy.artLayers.add();
            if (maskLayer.id !== copy.layers[0].id)
                maskLayer.move(copy.layers[0], ElementPlacement.PLACEBEFORE);
            copy.activeLayer = maskLayer;
            copy.selection.selectAll();
            fill(copy, 0);
            copy.selection.load(alpha);
            fill(copy, 255);
            copy.selection.deselect();
            alpha.remove();
            copy.bitsPerChannel = BitsPerChannelType.EIGHT;
            png(copy, config.mask);
        }
        return { document: source, region: area, mask: !!alpha };
    } finally {
        if (copy) copy.close(SaveOptions.DONOTSAVECHANGES);
        app.activeDocument = original;
    }
}

function findDocument(wanted) {
    for (var i = 0; i < app.documents.length; i++) {
        var doc = app.documents[i];
        app.activeDocument = doc;
        if (activeId("document") !== wanted.id) continue;
        if (px(doc.width) !== wanted.width || px(doc.height) !== wanted.height) break;
        return doc;
    }
    fail("PS_DOCUMENT_CHANGED", "取图时的原文档已关闭或尺寸已改变，结果已保留。");
}

function curveData(adjustments) {
    var type = new ActionDescriptor();
    type.putEnumerated(S("presetKind"), S("presetKindType"), S("presetKindCustom"));
    var list = new ActionList();
    for (var i = 0; i < adjustments.length; i++) {
        var curve = new ActionDescriptor();
        var channel = new ActionReference();
        channel.putEnumerated(C("Chnl"), C("Chnl"), C(adjustments[i].channel));
        curve.putReference(C("Chnl"), channel);
        var points = new ActionList();
        for (var j = 0; j < adjustments[i].points.length; j++) {
            var point = new ActionDescriptor();
            point.putDouble(C("Hrzn"), adjustments[i].points[j].horizontal);
            point.putDouble(C("Vrtc"), adjustments[i].points[j].vertical);
            points.putObject(C("Pnt "), point);
        }
        curve.putList(C("Crv "), points);
        list.putObject(C("CrvA"), curve);
    }
    type.putList(C("Adjs"), list);
    return type;
}

function adjustment(doc, resultGroup, plan, pixelId) {
    var command = new ActionDescriptor();
    var target = new ActionReference();
    target.putClass(C("AdjL"));
    command.putReference(C("null"), target);
    var layer = new ActionDescriptor();
    layer.putString(C("Nm  "), "吻君 · 自然校色 · " + plan.name + " [T" + pixelId + "]");
    var type = new ActionDescriptor();
    if (plan.kind === "curves") {
        layer.putObject(C("Type"), C("Crvs"), curveData(plan.adjustments));
    } else if (plan.kind === "balance") {
        var names = ["shadowLevels", "midtoneLevels", "highlightLevels"];
        var zones = [plan.shadows || [0,0,0], plan.levels, plan.highlights || [0,0,0]];
        for (var index = 0; index < names.length; index++) {
            var levels = new ActionList();
            for (var channel = 0; channel < 3; channel++)
                levels.putInteger(zones[index][channel]);
            type.putList(S(names[index]), levels);
        }
        type.putBoolean(S("preserveLuminosity"), true);
        layer.putObject(C("Type"), S("colorBalance"), type);
    } else {
        type.putInteger(S("brightness"), plan.brightness);
        type.putInteger(S("contrast"), plan.contrast);
        type.putBoolean(S("useLegacy"), false);
        layer.putObject(C("Type"), S("brightnessEvent"), type);
    }
    command.putObject(C("Usng"), C("AdjL"), layer);
    executeAction(C("Mk  "), command, DialogModes.NO);
    var id = activeId("layer");
    if (id === pixelId) fail("PS_WRITE", "未能创建自然校色调整层。");
    if (plan.kind === "curves") {
        var set = new ActionDescriptor();
        var active = new ActionReference();
        active.putEnumerated(C("AdjL"), C("Ordn"), C("Trgt"));
        set.putReference(C("null"), active);
        set.putObject(C("T   "), C("Crvs"), curveData(plan.adjustments));
        executeAction(C("setd"), set, DialogModes.NO);
    }
    doc.activeLayer.opacity = plan.opacity;
    if (plan.blend === "color") doc.activeLayer.blendMode = BlendMode.COLORBLEND;
    else doc.activeLayer.blendMode = BlendMode.LUMINOSITY;
    if (doc.activeLayer.parent.id !== resultGroup.id)
        doc.activeLayer.move(resultGroup, ElementPlacement.INSIDE);
    return id;
}

var writeTask;

function applyLayerBlend(layer, blendMode, opacity) {
    if (blendMode && blendMode !== "normal") {
        var modes = {
            screen: BlendMode.SCREEN,
            multiply: BlendMode.MULTIPLY,
            linearDodge: BlendMode.LINEARDODGE,
            overlay: BlendMode.OVERLAY,
            softLight: BlendMode.SOFTLIGHT
        };
        if (!modes[blendMode]) fail("PS_BLEND", "不支持该混合模式。");
        layer.blendMode = modes[blendMode];
    }
    if (typeof opacity === "number" && opacity >= 0 && opacity <= 100 && opacity < 100) {
        layer.opacity = opacity;
    }
}

function doWrite() {
    var task = writeTask;
    var selection;
    if (selectionBounds(task.document)) {
        selection = task.document.channels.add();
        task.document.selection.store(selection);
        task.document.activeChannels = task.document.componentChannels;
        task.document.selection.deselect();
    }
    try {
        app.activeDocument = task.input;
        var oldBounds = bounds(task.input.activeLayer.bounds);
        var art = task.input.activeLayer.duplicate(task.document, ElementPlacement.PLACEATBEGINNING);
        app.activeDocument = task.document;
        var top = task.document.layers[0];
        if (art.id !== top.id) art.move(top, ElementPlacement.PLACEBEFORE);
        task.document.activeLayer = art;
        art.name = task.config.name;
        var current = bounds(art.bounds);
        art.translate(task.config.bounds.x + oldBounds.x - current.x,
            task.config.bounds.y + oldBounds.y - current.y);
        applyLayerBlend(art, task.config.blendMode, task.config.opacity);
        var resultGroup;
        if (task.config.adjustments.length) {
            resultGroup = task.document.layerSets.add();
            resultGroup.name = task.config.name;
            // A Normal group limits the editable adjustments to this result.
            resultGroup.blendMode = BlendMode.NORMAL;
            art.move(resultGroup, ElementPlacement.INSIDE);
            task.document.activeLayer = art;
        }
        task.layerId = activeId("layer");
        task.colorIds = [];
        for (var i = 0; i < task.config.adjustments.length; i++)
            task.colorIds.push(adjustment(task.document, resultGroup, task.config.adjustments[i], task.layerId));
    } finally {
        if (selection) {
            app.activeDocument = task.document;
            task.document.selection.load(selection);
            selection.remove();
        }
    }
    if (!task.config.selectAdjustment && task.colorIds.length) {
        var select = new ActionDescriptor();
        var target = new ActionReference();
        target.putIdentifier(C("Lyr "), task.layerId);
        select.putReference(C("null"), target);
        select.putBoolean(C("MkVs"), false);
        executeAction(C("slct"), select, DialogModes.NO);
    }
}

function writeInHistory() {
    try { doWrite(); }
    catch (error) { writeTask.failure = error; }
}

function doWriteLayers() {
    var task = writeTask;
    var selection;
    if (selectionBounds(task.document)) {
        selection = task.document.channels.add();
        task.document.selection.store(selection);
        task.document.activeChannels = task.document.componentChannels;
        task.document.selection.deselect();
    }
    try {
        var group;
        if (task.config.groupName) {
            app.activeDocument = task.document;
            group = task.document.layerSets.add();
            group.name = task.config.groupName;
            group.blendMode = BlendMode.PASSTHROUGH;
            if (group.id !== task.document.layers[0].id)
                group.move(task.document.layers[0], ElementPlacement.PLACEBEFORE);
            task.document.activeLayer = group;
            task.groupId = activeId("layer");
        }
        task.layerIds = [];
        for (var i = 0; i < task.inputs.length; i++) {
            var spec = task.config.layers[i];
            var inputDoc = task.inputs[i];
            app.activeDocument = inputDoc;
            var oldBounds = bounds(inputDoc.activeLayer.bounds);
            var art = inputDoc.activeLayer.duplicate(task.document, ElementPlacement.PLACEATBEGINNING);
            app.activeDocument = task.document;
            art.name = spec.name;
            var current = bounds(art.bounds);
            art.translate(task.config.bounds.x + oldBounds.x - current.x,
                task.config.bounds.y + oldBounds.y - current.y);
            applyLayerBlend(art, spec.blendMode, spec.opacity);
            if (group) {
                if (group.layers.length === 0) art.move(group, ElementPlacement.INSIDE);
                else art.move(group.layers[0], ElementPlacement.PLACEBEFORE);
            } else {
                var top = task.document.layers[0];
                if (art.id !== top.id) art.move(top, ElementPlacement.PLACEBEFORE);
            }
            task.document.activeLayer = art;
            task.layerIds.push(activeId("layer"));
        }
        if (group) task.document.activeLayer = group;
    } finally {
        if (selection) {
            app.activeDocument = task.document;
            task.document.selection.load(selection);
            selection.remove();
        }
    }
}

function writeLayersInHistory() {
    try { doWriteLayers(); }
    catch (error) { writeTask.failure = error; }
}

function writeLayers(config) {
    var previous = app.documents.length ? app.activeDocument : null;
    var inputs = [];
    var destination, before;
    try {
        destination = findDocument(config.document);
        var depth = String(destination.bitsPerChannel);
        for (var i = 0; i < config.layers.length; i++) {
            var input = app.open(new File(config.layers[i].image));
            inputs.push(input);
            if (String(input.bitsPerChannel) !== depth) {
                if (depth === "BitsPerChannelType.SIXTEEN") input.bitsPerChannel = BitsPerChannelType.SIXTEEN;
                else if (depth === "BitsPerChannelType.EIGHT") input.bitsPerChannel = BitsPerChannelType.EIGHT;
                else fail("PS_DEPTH", "桌面版 Photoshop 联动目前支持 8 位和 16 位文档。");
            }
        }
        app.activeDocument = destination;
        before = destination.activeHistoryState;
        var historyName = config.groupName || config.layers[config.layers.length - 1].name;
        writeTask = { config: config, inputs: inputs, document: destination };
        destination.suspendHistory(historyName, "writeLayersInHistory()");
        if (writeTask.failure) throw writeTask.failure;
        if (!writeTask.layerIds || writeTask.layerIds.length !== config.layers.length)
            fail("PS_WRITE", "Photoshop 未完成图层回贴，结果已保留。");
        return { groupId: writeTask.groupId, layerIds: writeTask.layerIds };
    } catch (error) {
        if (before) {
            try { app.activeDocument = destination; destination.activeHistoryState = before; }
            catch (rollback) {
                fail("PS_ROLLBACK", "回贴及撤销未完成，请检查 Photoshop 图层。");
            }
        }
        if (error.code) throw error;
        fail("PS_WRITE", "Photoshop 图层回贴失败，结果已保留。" + String(error.message || error));
    } finally {
        writeTask = null;
        for (var j = 0; j < inputs.length; j++) {
            try { inputs[j].close(SaveOptions.DONOTSAVECHANGES); } catch (_) {}
        }
        if (destination) app.activeDocument = destination;
        else if (previous) app.activeDocument = previous;
    }
}

function write(config) {
    var previous = app.documents.length ? app.activeDocument : null;
    var input, destination, before;
    try {
        destination = findDocument(config.document);
        input = app.open(new File(config.image));
        var depth = String(destination.bitsPerChannel);
        if (String(input.bitsPerChannel) !== depth) {
            if (depth === "BitsPerChannelType.SIXTEEN") input.bitsPerChannel = BitsPerChannelType.SIXTEEN;
            else if (depth === "BitsPerChannelType.EIGHT") input.bitsPerChannel = BitsPerChannelType.EIGHT;
            else fail("PS_DEPTH", "桌面版 Photoshop 联动目前支持 8 位和 16 位文档。");
        }
        app.activeDocument = destination;
        before = destination.activeHistoryState;
        writeTask = { config: config, input: input, document: destination };
        destination.suspendHistory(config.name, "writeInHistory()");
        if (writeTask.failure) throw writeTask.failure;
        if (!writeTask.layerId || writeTask.colorIds.length !== config.adjustments.length)
            fail("PS_WRITE", "Photoshop 未完成回贴，结果已保留。");
        return { layerId: writeTask.layerId, colorIds: writeTask.colorIds };
    } catch (error) {
        if (before) {
            try { app.activeDocument = destination; destination.activeHistoryState = before; }
            catch (rollback) {
                fail("PS_ROLLBACK", "回贴及撤销未完成，请检查 Photoshop 图层。");
            }
        }
        if (error.code) throw error;
        fail("PS_WRITE", "Photoshop 回贴失败，结果已保留。" + error.message);
    } finally {
        writeTask = null;
        if (input) input.close(SaveOptions.DONOTSAVECHANGES);
        if (previous) app.activeDocument = previous;
    }
}

// History snapshots are history commands themselves. Do not nest a history
// selection inside suspendHistory (it would invalidate the state being selected).
function agentSnapshot(config) {
    var a = config.args, ref = new ActionReference(), d = new ActionDescriptor();
    if (a.activeOnly && (!app.documents.length || activeId("document") !== a.documentId))
        fail("PS_DOCUMENT_CHANGED", "检查点与活动文档不一致。");
    if (config.action === "snapshot_create") {
        if (!app.documents.length && config.documentId !== undefined)
            fail("PS_DOCUMENT_CHANGED", "本轮文档已关闭。");
        if (!app.documents.length) return null;
        if (config.documentId !== undefined && activeId("document") !== config.documentId)
            fail("PS_DOCUMENT_CHANGED", "活动文档已切换，请回到本轮原文档。");
        ref.putClass(C("SnpS"));
        d.putReference(C("null"), ref);
        var from = new ActionReference();
        from.putProperty(C("HstS"), C("CrnH"));
        d.putReference(C("From"), from);
        d.putString(C("Nm  "), a.snapshotName);
        d.putEnumerated(C("Usng"), C("HstS"), C("FllD"));
        executeAction(C("Mk  "), d, DialogModes.NO);
        return {documentId:activeId("document"), documentName:app.activeDocument.name, snapshotName:a.snapshotName,
            layerIds:collectLayerIds(app.activeDocument.layers, [])};
    }
    var previous = app.documents.length ? app.activeDocument : null;
    for (var i = 0; i < app.documents.length; i++) {
        app.activeDocument = app.documents[i];
        if (activeId("document") !== a.documentId) continue;
        try {
            ref.putName(C("SnpS"), a.snapshotName);
            d.putReference(C("null"), ref);
            executeAction(C("slct"), d, DialogModes.NO);
            return {restored:true, documentId:a.documentId, snapshotName:a.snapshotName};
        } catch (_) {
            if (previous) app.activeDocument = previous;
            fail("PS_SNAPSHOT", "找不到此轮的历史快照，可能已清除历史或重新打开文档。");
        }
    }
    if (previous) app.activeDocument = previous;
    fail("PS_DOCUMENT", "此轮对应的 Photoshop 文档已关闭，无法回退。");
}

function safeRead(read, fallback) {
    try { var v = read(); return v === undefined ? fallback : v; }
    catch (_) { return fallback; }
}

function layerInfo(layer) {
    var ref = new ActionReference();
    ref.putIdentifier(C("Lyr "), layer.id);
    var desc = safeRead(function () { return executeActionGet(ref); }, null);
    function flag(key) {
        return desc && desc.hasKey(S(key)) && desc.getBoolean(S(key));
    }
    var kind = safeRead(function () { return desc.getInteger(S("layerKind")); }, 0);
    var info = {
        id:layer.id, name:layer.name, visible:layer.visible, opacity:layer.opacity,
        kind:layer.typename === "LayerSet" ? "group" :
            layer.kind === LayerKind.TEXT ? "text" : layer.kind === LayerKind.SMARTOBJECT ? "smartObject" :
            kind === 4 || (kind >= 9 && kind <= 11) ? "shape" :
            kind === 2 ? "adjustment" : layer.kind === LayerKind.NORMAL ? "pixel" : "other",
        blendMode:String(layer.blendMode).replace(/^BlendMode\./,"").toLowerCase(),
        bounds:safeRead(function () { return bounds(layer.bounds); }, null),
        grouped:!!safeRead(function () { return layer.grouped; }, flag("group")),
        hasMask:!!(flag("hasUserMask") || flag("hasVectorMask") || flag("hasFilterMask"))
    };
    if (info.kind === "text") {
        var t = layer.textItem;
        info.text = {
            contents:safeRead(function () { return t.contents.slice(0, 20000); }, ""),
            font:safeRead(function () { return t.font; }, null),
            size:safeRead(function () { return t.size.as("pt"); }, null),
            colorHex:safeRead(function () { return "#" + t.color.rgb.hexValue; }, null),
            leading:safeRead(function () { return t.useAutoLeading ? null : t.leading.as("pt"); }, null),
            tracking:safeRead(function () { return t.tracking; }, null),
            justification:safeRead(function () { return String(t.justification).split(".").pop().toLowerCase(); }, null)
        };
    }
    return info;
}

function inspectScene(doc) {
    var scene = snapshot(doc), count = 0;
    function walk(parent) {
        var list = [];
        for (var i = 0; i < parent.layers.length; i++) {
            if (count >= 200) { scene.truncated = true; break; }
            var layer = parent.layers[i], item = layerInfo(layer);
            count++;
            if (item.kind === "group") item.children = walk(layer);
            list.push(item);
        }
        return list;
    }
    scene.layers = walk(doc);
    var openDocs = [];
    for (var j = 0; j < app.documents.length; j++) {
        var d = app.documents[j];
        openDocs.push({id:d.id, name:d.name, width:px(d.width), height:px(d.height), active:d.id === doc.id});
    }
    if (openDocs.length) scene.openDocuments = openDocs;
    return scene;
}

// Duplicated documents get new layer IDs. Map via the path within the layer tree.
function layerPath(doc, id, name) {
    var found;
    function walk(parent, path) {
        for (var i = 0; i < parent.layers.length; i++) {
            var layer = parent.layers[i], next = path.concat([i]);
            if (id ? layer.id === id : layer.name === name) {
                if (found) fail("PS_LAYER", "有多个同名图层，请使用图层 ID。");
                found = next;
                if (id) return;
            }
            if (layer.typename === "LayerSet") walk(layer, next);
            if (id && found) return;
        }
    }
    walk(doc, []);
    if (!found) fail("PS_LAYER", "找不到指定图层，请重新检查文档。");
    return found;
}

function atPath(parent, path) {
    for (var i = 0; i < path.length; i++) parent = parent.layers[path[i]];
    return parent;
}

function getLayer(doc, id, name) { return atPath(doc, layerPath(doc, id, name)); }

function previewImage(doc, file, layerId, hide, selection, region, limit) {
    var path = layerId && layerPath(doc, layerId);
    var area = region || (selection && selectionBounds(doc));
    if (selection && !area) fail("PS_SELECTION", "请先框选预览区域。");
    var canvasWidth = px(doc.width), canvasHeight = px(doc.height);
    area = area ? intersection(area, {width:canvasWidth,height:canvasHeight}) :
        {x:0,y:0,width:canvasWidth,height:canvasHeight};
    var maxSide = limit || 2048;
    var copy;
    try {
        copy = doc.duplicate("Comfdex Preview " + new Date().getTime(), !path);
        if (path) {
            var layer = atPath(copy, path);
            if (hide) layer.visible = false;
            else {
                keepOnly(layer);
                if (layer.typename === "ArtLayer" && layer.grouped) layer.grouped = false;
            }
        }
        crop(copy, area);
        if (selectionBounds(copy)) copy.selection.deselect();
        normalize(copy, false);
        var scale = Math.min(1, maxSide / Math.max(px(copy.width), px(copy.height)));
        if (scale < 1) copy.resizeImage(
            UnitValue(Math.max(1, Math.round(px(copy.width)*scale)), "px"),
            UnitValue(Math.max(1, Math.round(px(copy.height)*scale)), "px"),
            undefined, ResampleMethod.BICUBIC);
        png(copy, file);
        return {width:px(copy.width), height:px(copy.height), area:area, maxSide:maxSide,
            canvasWidth:canvasWidth, canvasHeight:canvasHeight};
    } finally {
        if (copy) copy.close(SaveOptions.DONOTSAVECHANGES);
        app.activeDocument = doc;
    }
}

function agentColor(hex) {
    var color = new SolidColor();
    color.rgb.hexValue = hex.replace(/^#/,"");
    return color;
}

function rgbData(hex) {
    var d = new ActionDescriptor(), rgb = agentColor(hex).rgb;
    d.putDouble(C("Rd  "), rgb.red);
    d.putDouble(C("Grn "), rgb.green);
    d.putDouble(C("Bl  "), rgb.blue);
    return d;
}

function integers(values) {
    var list = new ActionList();
    for (var i = 0; i < values.length; i++) list.putInteger(values[i]);
    return list;
}

function adjustmentData(a) {
    var d = new ActionDescriptor(), list = new ActionList(), item = new ActionDescriptor();
    var type = S(a.kind);
    if (a.kind === "curves") {
        type = C("Crvs");
        d = curveData(a.curves);
    } else if (a.kind === "colorBalance") {
        d.putList(S("shadowLevels"), integers(a.shadows || [0,0,0]));
        d.putList(S("midtoneLevels"), integers(a.midtones || [0,0,0]));
        d.putList(S("highlightLevels"), integers(a.highlights || [0,0,0]));
        d.putBoolean(S("preserveLuminosity"), a.preserveLuminosity !== false);
    } else if (a.kind === "hueSaturation") {
        type = C("HStr");
        d.putBoolean(C("Clrz"), !!a.colorize);
        item.putInteger(C("H   "), a.hue || 0);
        item.putInteger(C("Strt"), a.saturation || 0);
        item.putInteger(C("Lght"), a.lightness || 0);
        list.putObject(C("Hst2"), item);
        d.putList(C("Adjs"), list);
    } else if (a.kind === "brightnessContrast") {
        type = S("brightnessEvent");
        d.putInteger(S("brightness"), a.brightness || 0);
        d.putInteger(S("contrast"), a.contrast || 0);
        d.putBoolean(S("useLegacy"), false);
    } else if (a.kind === "levels") {
        type = C("Lvls");
        var channel = new ActionReference();
        channel.putEnumerated(C("Chnl"), C("Chnl"), C("Cmps"));
        item.putReference(C("Chnl"), channel);
        var white = a.inputWhite === undefined ? 255 : a.inputWhite;
        if ((a.inputBlack || 0) >= white) fail("PS_LEVELS", "输入黑场必须小于白场。");
        item.putList(C("Inpt"), integers([a.inputBlack || 0, white]));
        item.putDouble(C("Gmm "), a.gamma || 1);
        item.putList(C("Otpt"), integers([a.outputBlack || 0, a.outputWhite === undefined ? 255 : a.outputWhite]));
        list.putObject(C("LvlA"), item);
        d.putList(C("Adjs"), list);
    } else if (a.kind === "vibrance") {
        d.putInteger(S("vibrance"), a.vibrance || 0);
        d.putInteger(S("saturation"), a.saturation || 0);
    } else if (a.kind === "photoFilter" || a.kind === "solidColor") {
        d.putObject(C("Clr "), C("RGBC"), rgbData(a.colorHex));
        if (a.kind === "photoFilter") {
            d.putInteger(S("density"), a.density || 25);
            d.putBoolean(S("preserveLuminosity"), a.preserveLuminosity !== false);
        } else type = S("solidColorLayer");
    } else fail("PS_ADJUST", "未知的调整层类型。");
    return {type:type, data:d};
}

function appearance(layer, a) {
    if (a.visible !== undefined) layer.visible = a.visible;
    if (a.opacity !== undefined) layer.opacity = a.opacity;
    if (a.blendMode) {
        var key = a.blendMode.toUpperCase().replace(/[\s_-]/g, "");
        if (key === "COLOR") key = "COLORBLEND";
        if (!BlendMode[key]) fail("PS_BLEND", "不支持该混合模式。");
        layer.blendMode = BlendMode[key];
    }
    if (a.clipToLayer !== undefined && layer.grouped !== a.clipToLayer) layer.grouped = a.clipToLayer;
}

function ensureUnlockedLayer(doc, layer) {
    if (!layer) fail("PS_LAYER", "请先选择目标图层。");
    if (!layer.isBackgroundLayer) return layer;
    doc.activeLayer = layer;
    layer.isBackgroundLayer = false;
    return doc.activeLayer;
}

function addAdjustment(doc, a) {
    var target = a.targetLayerId ? getLayer(doc, a.targetLayerId) : doc.activeLayer;
    if (a.clipToLayer) target = ensureUnlockedLayer(doc, target);
    doc.activeLayer = target;
    var cls = a.kind === "solidColor" ? S("contentLayer") : C("AdjL");
    var value = adjustmentData(a), make = new ActionDescriptor();
    var ref = new ActionReference(), layer = new ActionDescriptor();
    ref.putClass(cls);
    make.putReference(C("null"), ref);
    layer.putString(C("Nm  "), a.name || "Comfdex · " + a.kind);
    layer.putObject(C("Type"), value.type, value.data);
    make.putObject(C("Usng"), cls, layer);
    executeAction(C("Mk  "), make, DialogModes.NO);
    var created = doc.activeLayer;
    if (created.id === target.id) fail("PS_ADJUST", "未能创建调整图层。");
    if (a.kind !== "solidColor") {
        var set = new ActionDescriptor(), current = new ActionReference();
        current.putEnumerated(C("AdjL"), C("Ordn"), C("Trgt"));
        set.putReference(C("null"), current);
        set.putObject(C("T   "), value.type, value.data);
        executeAction(C("setd"), set, DialogModes.NO);
    }
    if (created.parent.id !== target.parent.id || target.typename === "LayerSet")
        created.move(target, ElementPlacement.PLACEBEFORE);
    appearance(created, a);
    return {layerId:created.id, name:created.name};
}

function matchLayers(doc, config) {
    var ids = [], target = config.targetLayerId, clip = config.clipToLayer !== false;
    for (var i = 0; i < config.adjustments.length; i++) {
        var plan = config.adjustments[i];
        var result = addAdjustment(doc, {
            kind:plan.kind === "balance" ? "colorBalance" : plan.kind === "brightness" ? "brightnessContrast" : "curves",
            curves:plan.adjustments, shadows:plan.shadows, midtones:plan.levels, highlights:plan.highlights, brightness:plan.brightness, contrast:plan.contrast,
            name:"Comfdex · 追色 · " + plan.name, targetLayerId:target, opacity:plan.opacity,
            blendMode:plan.blend === "color" ? "color" : "luminosity", clipToLayer:clip
        });
        ids.push(result.layerId);
        target = result.layerId;
    }
    return {targetLayerId:config.targetLayerId, layerIds:ids};
}

function editText(doc, a) {
    var layer;
    if (a.create) {
        layer = doc.artLayers.add();
        layer.kind = LayerKind.TEXT;
        if (a.layerName) layer.name = a.layerName;
    } else {
        layer = getLayer(doc, a.layerId, a.layerName);
        if (layer.typename !== "ArtLayer" || layer.kind !== LayerKind.TEXT)
            fail("PS_TEXT", "目标不是可编辑的文字图层。");
    }
    doc.activeLayer = layer;
    var t = layer.textItem;
    if (a.contents !== undefined) t.contents = a.contents.replace(/\r?\n/g, "\r");
    if (a.font) t.font = a.font;
    if (a.size !== undefined) t.size = UnitValue(a.size,"pt");
    if (a.colorHex) t.color = agentColor(a.colorHex);
    if (a.leading !== undefined) { t.useAutoLeading = false; t.leading = UnitValue(a.leading,"pt"); }
    if (a.tracking !== undefined) t.tracking = a.tracking;
    if (a.justification) t.justification = Justification[a.justification.toUpperCase()];
    if (a.x !== undefined || a.y !== undefined) {
        var pos = t.position;
        t.position = [a.x === undefined ? pos[0] : UnitValue(a.x,"px"),
            a.y === undefined ? pos[1] : UnitValue(a.y,"px")];
    }
    return {layerId:layer.id, name:layer.name, text:layerInfo(layer).text};
}

function editAdjustment(doc, a) {
    var layer = getLayer(doc, a.layerId, a.layerName);
    doc.activeLayer = layer;
    var cls = a.kind === "solidColor" ? S("contentLayer") : C("AdjL");
    var value = adjustmentData(a);
    var set = new ActionDescriptor(), current = new ActionReference();
    current.putEnumerated(cls, C("Ordn"), C("Trgt"));
    set.putReference(C("null"), current);
    set.putObject(C("T   "), value.type, value.data);
    executeAction(C("setd"), set, DialogModes.NO);
    if (a.name !== undefined) layer.name = a.name;
    appearance(layer, a);
    return {layerId:layer.id, name:layer.name, kind:a.kind, edited:true};
}

function hasVisibleLayer(parent) {
    for (var i = 0; i < parent.layers.length; i++) {
        var layer = parent.layers[i];
        if (layer.visible && (layer.typename !== "LayerSet" || hasVisibleLayer(layer))) return true;
    }
    return false;
}

function stampVisibleLayer(doc, name) {
    if (!hasVisibleLayer(doc)) fail("PS_LAYER", "没有可盖印的可见图层。");
    var top = doc.artLayers.add();
    if (doc.layers.length && top.id !== doc.layers[0].id)
        top.move(doc.layers[0], ElementPlacement.PLACEBEFORE);
    doc.activeLayer = top;
    var desc = new ActionDescriptor();
    desc.putBoolean(C("Dplc"), true);
    executeAction(C("MrgV"), desc, DialogModes.NO);
    var stamped = doc.activeLayer;
    if (name) stamped.name = name;
    return stamped;
}

function prepareFilterTarget(doc, a, defaultName) {
    var layer = a.stampVisible
        ? stampVisibleLayer(doc, a.name || defaultName)
        : (a.layerId !== undefined || a.layerName !== undefined)
            ? getLayer(doc, a.layerId, a.layerName)
            : doc.activeLayer;
    if (a.clipToLayer) layer = ensureUnlockedLayer(doc, layer);
    doc.activeLayer = layer;
    var smart = a.asSmartFilter !== false;
    if (smart && layer.kind !== LayerKind.SMARTOBJECT) {
        executeAction(S("newPlacedLayer"), new ActionDescriptor(), DialogModes.NO);
        layer = doc.activeLayer;
    }
    if (!a.stampVisible && a.name !== undefined) layer.name = a.name;
    return {layer:layer, smart:smart};
}

function cameraRaw(doc, a) {
    var prepared = prepareFilterTarget(doc, a, "Comfdex · Camera Raw");
    var layer = prepared.layer;
    var replacedSmartFilter = false;
    if (prepared.smart && a.replaceSmartFilter && !a.stampVisible) {
        try {
            var del = new ActionDescriptor(), ref = new ActionReference();
            ref.putEnumerated(S("filterFX"), C("Ordn"), C("Al  "));
            ref.putEnumerated(C("Lyr "), C("Ordn"), C("Trgt"));
            del.putReference(C("null"), ref);
            executeAction(C("Dlt "), del, DialogModes.NO);
            replacedSmartFilter = true;
        } catch (_) {}
    }
    var desc = new ActionDescriptor();
    desc.putString(C("CMod"), "Filter");
    desc.putEnumerated(C("Sett"), C("Sett"), C("Cst "));
    if (a.temperature !== undefined || a.tint !== undefined) {
        desc.putEnumerated(C("WBal"), C("WBal"), C("Cst "));
    }
    var applied = [];
    if (a.exposure !== undefined) {
        desc.putDouble(C("Ex12"), Number(a.exposure));
        applied.push("exposure");
    }
    var intMap = [
        ["temperature", "Temp"], ["tint", "Tint"], ["contrast", "Cr12"],
        ["highlights", "Hi12"], ["shadows", "Sh12"], ["whites", "Wh12"], ["blacks", "Bk12"],
        ["texture", "CrTx"], ["clarity", "Cl12"], ["dehaze", "Dhze"],
        ["vibrance", "Vibr"], ["saturation", "Strt"],
        ["shadowHue", "STSH"], ["shadowSaturation", "STSS"],
        ["highlightHue", "STHH"], ["highlightSaturation", "STHS"], ["colorBalance", "STBA"],
        ["sharpening", "Shrp"], ["luminanceNoiseReduction", "LNR "], ["colorNoiseReduction", "CNR "],
        ["grainAmount", "Grna"], ["grainSize", "Grns"], ["grainRoughness", "Grnf"],
        ["vignetteAmount", "PCVA"]
    ];
    for (var i = 0; i < intMap.length; i++) {
        var key = intMap[i][0], cid = intMap[i][1];
        if (a[key] !== undefined) {
            desc.putInteger(C(cid), Math.round(Number(a[key])));
            applied.push(key);
        }
    }
    var hslGroups = [["hslHue", "HA_"], ["hslSaturation", "SA_"], ["hslLuminance", "LA_"]];
    var hslColors = [
        ["red", "R"], ["orange", "O"], ["yellow", "Y"], ["green", "G"],
        ["aqua", "A"], ["blue", "B"], ["purple", "P"], ["magenta", "M"]
    ];
    for (var g = 0; g < hslGroups.length; g++) {
        var obj = a[hslGroups[g][0]];
        if (!obj) continue;
        for (var c = 0; c < hslColors.length; c++) {
            var cname = hslColors[c][0], suffix = hslColors[c][1];
            if (obj[cname] !== undefined) {
                desc.putInteger(C(hslGroups[g][1] + suffix), Math.round(Number(obj[cname])));
                applied.push(hslGroups[g][0] + "." + cname);
            }
        }
    }
    if (!applied.length) fail("PS_ACR", "请至少指定一项 Camera Raw 调整参数。");
    executeAction(S("Adobe Camera Raw Filter"), desc, DialogModes.NO);
    appearance(layer, a);
    var res = {layerId:layer.id, name:layer.name, smartFilter:prepared.smart, applied:applied};
    if (replacedSmartFilter) res.replacedSmartFilter = true;
    return res;
}

function applyFilter(doc, a) {
    var prepared = prepareFilterTarget(doc, a, "Comfdex · " + a.kind);
    var layer = prepared.layer;
    var desc = new ActionDescriptor();
    if (a.kind === "gaussianBlur") {
        desc.putUnitDouble(C("Rds "), C("#Pxl"), a.radius === undefined ? 5 : Number(a.radius));
        executeAction(C("GsnB"), desc, DialogModes.NO);
    } else if (a.kind === "motionBlur") {
        desc.putInteger(C("Angl"), a.angle === undefined ? 0 : Math.round(Number(a.angle)));
        desc.putUnitDouble(C("Dstn"), C("#Pxl"), a.distance === undefined ? 20 : Number(a.distance));
        executeAction(C("MtnB"), desc, DialogModes.NO);
    } else if (a.kind === "surfaceBlur") {
        desc.putUnitDouble(C("Rds "), C("#Pxl"), a.radius === undefined ? 8 : Number(a.radius));
        desc.putInteger(C("Thsh"), a.threshold === undefined ? 15 : Math.round(Number(a.threshold)));
        executeAction(S("surfaceBlur"), desc, DialogModes.NO);
    } else if (a.kind === "highPass") {
        desc.putUnitDouble(C("Rds "), C("#Pxl"), a.radius === undefined ? 2.5 : Number(a.radius));
        executeAction(C("HghP"), desc, DialogModes.NO);
    } else if (a.kind === "unsharpMask") {
        desc.putUnitDouble(C("Amnt"), C("#Prc"), a.amount === undefined ? 80 : Number(a.amount));
        desc.putUnitDouble(C("Rds "), C("#Pxl"), a.radius === undefined ? 1.5 : Number(a.radius));
        desc.putInteger(C("Thsh"), a.threshold === undefined ? 0 : Math.round(Number(a.threshold)));
        executeAction(C("UnsM"), desc, DialogModes.NO);
    } else if (a.kind === "addNoise") {
        desc.putEnumerated(C("Dstr"), C("Dstr"), a.distribution === "uniform" ? C("Unfr") : C("Gsn "));
        desc.putUnitDouble(C("Nose"), C("#Prc"), a.amount === undefined ? 3 : Number(a.amount));
        desc.putBoolean(C("Mnch"), a.monochromatic !== false);
        executeAction(C("AdNs"), desc, DialogModes.NO);
    } else fail("PS_FILTER", "不支持该滤镜类型。");
    appearance(layer, a);
    return {layerId:layer.id, name:layer.name, kind:a.kind, smartFilter:prepared.smart};
}

function listActions() {
    var sets = [];
    for (var i = 1; i <= 100; i++) {
        var setRef = new ActionReference();
        setRef.putIndex(C("ASet"), i);
        var setDesc;
        try { setDesc = executeActionGet(setRef); } catch (_) { break; }
        var setName = setDesc.getString(C("Nm  "));
        var count = setDesc.getInteger(C("NmbC"));
        var actions = [];
        for (var j = 1; j <= count && j <= 200; j++) {
            var actRef = new ActionReference();
            actRef.putIndex(C("Actn"), j);
            actRef.putIndex(C("ASet"), i);
            try { actions.push(executeActionGet(actRef).getString(C("Nm  "))); } catch (_) {}
        }
        sets.push({name:setName, actions:actions});
    }
    return {sets:sets};
}

function playAction(doc, a) {
    if (a.layerId !== undefined || a.layerName !== undefined) {
        doc.activeLayer = getLayer(doc, a.layerId, a.layerName);
    }
    app.doAction(a.actionName, a.actionSet);
    return {actionSet:a.actionSet, actionName:a.actionName, played:true, layerId:activeId("layer")};
}

function selectionMask(doc, a) {
    if (a.layerId !== undefined || a.layerName !== undefined) {
        doc.activeLayer = getLayer(doc, a.layerId, a.layerName);
    }
    var op = a.action;
    if (op === "selectSubject") {
        var sd = new ActionDescriptor();
        sd.putBoolean(S("sampleAllLayers"), false);
        executeAction(S("autoCutout"), sd, DialogModes.NO);
    } else if (op === "selectSky") {
        executeAction(S("selectSky"), new ActionDescriptor(), DialogModes.NO);
    } else if (op === "selectAll") {
        doc.selection.selectAll();
    } else if (op === "deselect") {
        doc.selection.deselect();
    } else if (op === "invertSelection") {
        doc.selection.invert();
    } else if (op === "feather") {
        doc.selection.feather(Number(a.radius));
    } else if (op === "expand") {
        doc.selection.expand(UnitValue(Number(a.pixels), "px"));
    } else if (op === "contract") {
        doc.selection.contract(UnitValue(Number(a.pixels), "px"));
    } else if (op === "rectSelection" || op === "ellipseSelection" || op === "polygonSelection") {
        var modes = {replace:SelectionType.REPLACE, add:SelectionType.EXTEND,
            subtract:SelectionType.DIMINISH, intersect:SelectionType.INTERSECT};
        var points = [], i;
        if (op === "polygonSelection") {
            for (i = 0; i < a.points.length; i++) points.push([a.points[i].x, a.points[i].y]);
        } else if (op === "ellipseSelection") {
            // ExtendScript only accepts polygon vertices, unlike UXP's selectEllipse.
            var steps = Math.min(2048, 4 * Math.ceil(Math.sqrt(Math.max(a.width, a.height))));
            steps = Math.max(48, steps);
            for (i = 0; i < steps; i++) {
                var angle = 2 * Math.PI * i / steps;
                points.push([a.x + a.width * (1 + Math.cos(angle)) / 2,
                    a.y + a.height * (1 + Math.sin(angle)) / 2]);
            }
        } else points = [[a.x, a.y], [a.x + a.width, a.y],
            [a.x + a.width, a.y + a.height], [a.x, a.y + a.height]];
        doc.selection.select(points, modes[a.combine || "replace"], 0, op !== "rectSelection");
        return {action:op, layerId:doc.activeLayer.id, selection:selectionBounds(doc)};
    } else if (op === "addMask") {
        var layer = ensureUnlockedLayer(doc, doc.activeLayer);
        var ref = new ActionReference();
        ref.putIdentifier(C("Lyr "), layer.id);
        var info = executeActionGet(ref);
        if (info.hasKey(S("hasUserMask")) && info.getBoolean(S("hasUserMask")))
            selectionMask(doc, {action:"deleteMask"});
        var mode = a.mode || "revealSelection", selected = selectionBounds(doc);
        if (!selected || !selected.width || !selected.height) {
            if (mode === "revealSelection") mode = "revealAll";
            if (mode === "hideSelection") mode = "hideAll";
        }
        var md = new ActionDescriptor(), mr = new ActionReference();
        md.putClass(C("Nw  "), C("Chnl"));
        mr.putEnumerated(C("Chnl"), C("Chnl"), C("Msk "));
        md.putReference(C("At  "), mr);
        var modeMap = {revealSelection:C("RvlS"), hideSelection:C("HdSl"), revealAll:C("RvlA"), hideAll:C("HdAl")};
        md.putEnumerated(C("Usng"), C("UsrM"), modeMap[mode]);
        executeAction(C("Mk  "), md, DialogModes.NO);
        return {action:op, layerId:layer.id, mode:mode};
    } else if (op === "invertMask") {
        var sr = new ActionReference(), sdesc = new ActionDescriptor();
        sr.putEnumerated(C("Chnl"), C("Chnl"), C("Msk "));
        sdesc.putReference(C("null"), sr);
        sdesc.putBoolean(C("MkVs"), false);
        executeAction(C("slct"), sdesc, DialogModes.NO);
        executeAction(C("Invr"), new ActionDescriptor(), DialogModes.NO);
    } else if (op === "deleteMask") {
        var dr = new ActionReference(), ddesc = new ActionDescriptor();
        dr.putEnumerated(C("Chnl"), C("Chnl"), C("Msk "));
        ddesc.putReference(C("null"), dr);
        ddesc.putBoolean(C("Aply"), false);
        executeAction(C("Dlt "), ddesc, DialogModes.NO);
    } else fail("PS_MASK", "未知的选区或蒙版操作。");
    return {action:op, layerId:activeId("layer")};
}

function layerStyle(doc, a) {
    var layer = ensureUnlockedLayer(doc, getLayer(doc, a.layerId, a.layerName));
    doc.activeLayer = layer;
    if (a.clearAll) {
        var clr = new ActionDescriptor(), cref = new ActionReference();
        cref.putEnumerated(C("Lyr "), C("Ordn"), C("Trgt"));
        clr.putReference(C("null"), cref);
        executeAction(S("clearAllLayerEffects"), clr, DialogModes.NO);
        return {layerId:layer.id, name:layer.name, cleared:true};
    }
    var lefx = new ActionDescriptor();
    lefx.putUnitDouble(C("Scl "), C("#Prc"), 100);
    if (a.dropShadow) {
        var s = a.dropShadow, ds = new ActionDescriptor();
        ds.putBoolean(C("enab"), true);
        ds.putBoolean(S("present"), true);
        ds.putBoolean(S("showInDialog"), true);
        ds.putEnumerated(C("Md  "), C("BlnM"), C("Mltp"));
        ds.putObject(C("Clr "), C("RGBC"), rgbData(s.colorHex || "#000000"));
        ds.putUnitDouble(C("Opct"), C("#Prc"), s.opacity === undefined ? 45 : Number(s.opacity));
        ds.putBoolean(C("uglg"), false);
        ds.putUnitDouble(C("lagl"), C("#Ang"), s.angle === undefined ? 120 : Number(s.angle));
        ds.putUnitDouble(C("Dstn"), C("#Pxl"), s.distance === undefined ? 12 : Number(s.distance));
        ds.putUnitDouble(C("Ckmt"), C("#Pxl"), s.spread === undefined ? 0 : Number(s.spread));
        ds.putUnitDouble(C("blur"), C("#Pxl"), s.size === undefined ? 18 : Number(s.size));
        ds.putUnitDouble(C("Nose"), C("#Prc"), 0);
        ds.putBoolean(C("AntA"), false);
        lefx.putObject(C("DrSh"), C("DrSh"), ds);
    }
    if (a.outerGlow) {
        var g = a.outerGlow, og = new ActionDescriptor();
        og.putBoolean(C("enab"), true);
        og.putBoolean(S("present"), true);
        og.putBoolean(S("showInDialog"), true);
        og.putEnumerated(C("Md  "), C("BlnM"), C("Scrn"));
        og.putObject(C("Clr "), C("RGBC"), rgbData(g.colorHex || "#FFFFFF"));
        og.putUnitDouble(C("Opct"), C("#Prc"), g.opacity === undefined ? 60 : Number(g.opacity));
        og.putEnumerated(C("GlwT"), C("BETE"), C("SfBL"));
        og.putUnitDouble(C("Ckmt"), C("#Pxl"), g.spread === undefined ? 0 : Number(g.spread));
        og.putUnitDouble(C("blur"), C("#Pxl"), g.size === undefined ? 16 : Number(g.size));
        og.putUnitDouble(C("Nose"), C("#Prc"), 0);
        lefx.putObject(C("OrGl"), C("OrGl"), og);
    }
    if (a.stroke) {
        var st = a.stroke, fr = new ActionDescriptor();
        var posMap = {outside:C("OutF"), inside:C("InsF"), center:C("CtrF")};
        fr.putBoolean(C("enab"), true);
        fr.putBoolean(S("present"), true);
        fr.putBoolean(S("showInDialog"), true);
        fr.putEnumerated(C("Styl"), C("FStl"), posMap[st.position || "outside"] || C("OutF"));
        fr.putEnumerated(C("PntT"), C("FrFl"), C("SClr"));
        fr.putEnumerated(C("Md  "), C("BlnM"), C("Nrml"));
        fr.putUnitDouble(C("Opct"), C("#Prc"), st.opacity === undefined ? 100 : Number(st.opacity));
        fr.putUnitDouble(C("Sz  "), C("#Pxl"), st.size === undefined ? 3 : Number(st.size));
        fr.putObject(C("Clr "), C("RGBC"), rgbData(st.colorHex || "#FFFFFF"));
        lefx.putObject(C("FrFX"), C("FrFX"), fr);
    }
    if (a.gradientOverlay) {
        var gr = a.gradientOverlay, gf = new ActionDescriptor();
        gf.putBoolean(C("enab"), true);
        gf.putBoolean(S("present"), true);
        gf.putBoolean(S("showInDialog"), true);
        gf.putEnumerated(C("Md  "), C("BlnM"), S(gr.blendMode || "normal"));
        gf.putUnitDouble(C("Opct"), C("#Prc"), gr.opacity === undefined ? 100 : Number(gr.opacity));
        gf.putUnitDouble(C("Angl"), C("#Ang"), gr.angle === undefined ? 90 : Number(gr.angle));
        gf.putEnumerated(C("Type"), C("GrdT"), C("Lnr "));
        gf.putBoolean(C("Algn"), true);
        gf.putUnitDouble(C("Scl "), C("#Prc"), 100);
        var grad = new ActionDescriptor();
        grad.putString(C("Nm  "), "Comfdex Gradient");
        grad.putEnumerated(C("GrdF"), C("GrdF"), C("CstS"));
        grad.putDouble(C("Intr"), 4096);
        var clrs = new ActionList();
        var c1 = new ActionDescriptor();
        c1.putObject(C("Clr "), C("RGBC"), rgbData(gr.startHex || "#000000"));
        c1.putEnumerated(C("Type"), C("Clry"), C("UsrS"));
        c1.putInteger(C("Lctn"), 0);
        c1.putInteger(C("Mdpn"), 50);
        clrs.putObject(C("Clrt"), c1);
        var c2 = new ActionDescriptor();
        c2.putObject(C("Clr "), C("RGBC"), rgbData(gr.endHex || "#FFFFFF"));
        c2.putEnumerated(C("Type"), C("Clry"), C("UsrS"));
        c2.putInteger(C("Lctn"), 4096);
        c2.putInteger(C("Mdpn"), 50);
        clrs.putObject(C("Clrt"), c2);
        grad.putList(C("Clrs"), clrs);
        var trns = new ActionList();
        var t1 = new ActionDescriptor();
        t1.putUnitDouble(C("Opct"), C("#Prc"), 100);
        t1.putInteger(C("Lctn"), 0);
        t1.putInteger(C("Mdpn"), 50);
        trns.putObject(C("TrnS"), t1);
        var t2 = new ActionDescriptor();
        t2.putUnitDouble(C("Opct"), C("#Prc"), 100);
        t2.putInteger(C("Lctn"), 4096);
        t2.putInteger(C("Mdpn"), 50);
        trns.putObject(C("TrnS"), t2);
        grad.putList(C("Trns"), trns);
        gf.putObject(C("Grad"), C("Grdn"), grad);
        lefx.putObject(C("GrFl"), C("GrFl"), gf);
    }
    var set = new ActionDescriptor(), ref = new ActionReference();
    ref.putProperty(C("Prpr"), C("Lefx"));
    ref.putEnumerated(C("Lyr "), C("Ordn"), C("Trgt"));
    set.putReference(C("null"), ref);
    set.putObject(C("T   "), C("Lefx"), lefx);
    executeAction(C("setd"), set, DialogModes.NO);
    return {layerId:layer.id, name:layer.name, styled:true};
}

function manageLayer(doc, a) {
    var op = a.action;
    if (op === "stampVisible") {
        var stamped = stampVisibleLayer(doc, a.name || "Comfdex · 盖印");
        appearance(stamped, a);
        return {layerId:stamped.id, name:stamped.name, action:op};
    }
    var layer = op === "createGroup" ? doc.layerSets.add() : getLayer(doc,a.layerId,a.layerName);
    if (a.clipToLayer || /^(translate|moveTo|scale|align|reorder)$/.test(op)) layer = ensureUnlockedLayer(doc, layer);
    var id = layer.id;
    doc.activeLayer = layer;
    if (op === "delete") { layer.remove(); return {deleted:true,layerId:id}; }
    if (op === "convertToSmartObject") {
        if (layer.kind !== LayerKind.SMARTOBJECT) {
            executeAction(S("newPlacedLayer"), new ActionDescriptor(), DialogModes.NO);
            layer = doc.activeLayer;
        }
        if (a.name !== undefined) layer.name = a.name;
        appearance(layer, a);
        return {layerId:layer.id, name:layer.name, action:op};
    }
    if (op === "rasterize") {
        var rdesc = new ActionDescriptor(), rref = new ActionReference();
        rref.putEnumerated(C("Lyr "), C("Ordn"), C("Trgt"));
        rdesc.putReference(C("null"), rref);
        executeAction(S("rasterizeLayer"), rdesc, DialogModes.NO);
        layer = doc.activeLayer;
        if (a.name !== undefined) layer.name = a.name;
        appearance(layer, a);
        return {layerId:layer.id, name:layer.name, action:op};
    }
    if (op === "duplicate") layer = layer.duplicate();
    doc.activeLayer = layer;
    if (a.name !== undefined) layer.name = a.name;
    if (op === "translate") layer.translate(a.dx,a.dy);
    if (op === "scale") layer.resize(a.percentX,a.percentY,AnchorPosition.MIDDLECENTER);
    if (op === "moveTo" || op === "align") {
        var b = bounds(layer.bounds), x = a.x, y = a.y;
        if (op === "align") {
            var r = a.referenceLayerId ? bounds(getLayer(doc,a.referenceLayerId).bounds) :
                {x:0,y:0,width:px(doc.width),height:px(doc.height)};
            x = b.x; y = b.y;
            if (a.align === "left") x = r.x;
            if (a.align === "right") x = r.x + r.width - b.width;
            if (a.align === "centerX") x = r.x + (r.width-b.width)/2;
            if (a.align === "top") y = r.y;
            if (a.align === "bottom") y = r.y + r.height - b.height;
            if (a.align === "centerY") y = r.y + (r.height-b.height)/2;
        }
        layer.translate(x-b.x,y-b.y);
    }
    if (op === "reorder") {
        var siblings = layer.parent.layers;
        var target = a.reorder === "front" ? siblings[0] :
            a.reorder === "back" ? siblings[siblings.length-1] : getLayer(doc,a.targetLayerId);
        if (a.reorder === "below" && target.isBackgroundLayer) {
            target = ensureUnlockedLayer(doc, target);
            doc.activeLayer = layer;
        }
        var before = a.reorder === "front" || a.reorder === "above" ||
            (a.reorder === "back" && target.isBackgroundLayer);
        if (target.id !== layer.id) layer.move(target, before ? ElementPlacement.PLACEBEFORE : ElementPlacement.PLACEAFTER);
    }
    appearance(layer,a);
    return {layerId:layer.id, name:layer.name, action:op};
}

function batchLayers(doc, a) {
    var results = [];
    for (var i = 0; i < a.operations.length; i++) {
        results.push(manageLayer(doc, a.operations[i]));
    }
    return {results:results};
}

// Photoshop ActionJSON uses $ followed by four characters for legacy IDs.
function actionID(name) {
    return name.length === 5 && name.charAt(0) === "$" ? C(name.substring(1)) : S(name);
}

function actionJsonToReference(arr) {
    var ref = new ActionReference();
    if (!(arr instanceof Array)) arr = [arr];
    for (var i = 0; i < arr.length; i++) {
        var item = arr[i], cls = actionID(item._ref || item._class || "property");
        if (item._property !== undefined) ref.putProperty(cls, actionID(item._property));
        else if (item._id !== undefined) ref.putIdentifier(cls, item._id);
        else if (item._name !== undefined) ref.putName(cls, item._name);
        else if (item._index !== undefined) ref.putIndex(cls, item._index);
        else if (item._offset !== undefined) ref.putOffset(cls, item._offset);
        else if (item._enum !== undefined) ref.putEnumerated(cls, actionID(item._enum), actionID(item._value));
        else ref.putClass(cls);
    }
    return ref;
}

// Descriptor puts take a key; list puts take just the value. Native
// ExtendScript methods do not reliably implement Function.apply.
function putActionValue(out, key, v, asDouble) {
    var list = key === null, n, value;
    if (typeof v === "boolean") {
        if (list) out.putBoolean(v); else out.putBoolean(key, v);
    } else if (typeof v === "string") {
        if (list) out.putString(v); else out.putString(key, v);
    } else if (typeof v === "number") {
        if (!asDouble && Math.floor(v) === v && v >= -2147483648 && v <= 2147483647) {
            if (list) out.putInteger(v); else out.putInteger(key, v);
        } else {
            if (list) out.putDouble(v); else out.putDouble(key, v);
        }
    } else if (v instanceof Array) {
        value = actionJsonToList(v);
        if (list) out.putList(value); else out.putList(key, value);
    } else if (v._ref !== undefined) {
        value = actionJsonToReference(v);
        if (list) out.putReference(value); else out.putReference(key, value);
    } else if (v._class !== undefined) {
        n = actionID(v._class);
        if (list) out.putClass(n); else out.putClass(key, n);
    } else if (v._unit !== undefined) {
        n = actionID(v._unit);
        if (list) out.putUnitDouble(n, v._value); else out.putUnitDouble(key, n, v._value);
    } else if (v._enum !== undefined) {
        n = actionID(v._enum);
        value = actionID(v._value);
        if (list) out.putEnumerated(n, value); else out.putEnumerated(key, n, value);
    } else {
        n = actionID(v._obj || "object");
        value = actionJsonToDescriptor(v);
        if (list) out.putObject(n, value); else out.putObject(key, n, value);
    }
}

function actionJsonToList(arr) {
    var list = new ActionList();
    for (var i = 0; i < arr.length; i++) putActionValue(list, null, arr[i], false);
    return list;
}

function actionJsonToDescriptor(obj) {
    var desc = new ActionDescriptor();
    for (var key in obj) {
        if (!obj.hasOwnProperty(key) || key === "_obj" || key === "_options" || key === "_isCommand") continue;
        var v = obj[key];
        if (key === "_target") desc.putReference(C("null"), actionJsonToReference(v));
        else if (v instanceof Array && v.length && v[0]._ref)
            desc.putReference(actionID(key), actionJsonToReference(v));
        else putActionValue(desc, actionID(key), v, obj._obj === "RGBColor");
    }
    return desc;
}

function actionNameForID(id) {
    var name = safeRead(function () { return typeIDToStringID(id); }, "");
    return name || "$" + typeIDToCharID(id);
}

function actionResultValue(d, k, depth) {
    var t = d.getType(k), types = DescValueType;
    if (t === types.BOOLEANTYPE) return d.getBoolean(k);
    if (t === types.STRINGTYPE) return d.getString(k);
    if (t === types.INTEGERTYPE) return d.getInteger(k);
    if (t === types.LARGEINTEGERTYPE) return d.getLargeInteger(k);
    if (t === types.DOUBLETYPE) return d.getDouble(k);
    if (t === types.UNITDOUBLE) return {_unit:actionNameForID(d.getUnitDoubleType(k)), _value:d.getUnitDoubleValue(k)};
    if (t === types.ENUMERATEDTYPE) return {_enum:actionNameForID(d.getEnumerationType(k)), _value:actionNameForID(d.getEnumerationValue(k))};
    if (t === types.CLASSTYPE) return {_class:actionNameForID(d.getClass(k))};
    if (t === types.OBJECTTYPE) {
        var obj = actionResult(d.getObjectValue(k), false, depth + 1);
        obj._obj = actionNameForID(d.getObjectType(k));
        return obj;
    }
    if (t === types.LISTTYPE) return actionResult(d.getList(k), true, depth + 1);
    return null;
}

function actionResult(d, list, depth) {
    var result = list ? [] : {};
    if (!d || depth > 32) return result;
    for (var i = 0; i < d.count; i++) {
        var k = list ? i : d.getKey(i);
        var name = list ? i : actionNameForID(k);
        try { result[name] = actionResultValue(d, k, depth); }
        catch (_) { result[name] = null; }
    }
    return result;
}

function executeJson(command) {
    if (command._obj === "get") return executeActionGet(actionJsonToReference(command._target));
    var event = command._obj === "batchMultiGet" ? "multiGet" : command._obj;
    return executeAction(actionID(event), actionJsonToDescriptor(command), DialogModes.NO);
}

function batchPlay(doc, a) {
    var results = [];
    for (var i = 0; i < a.commands.length; i++) {
        var cmd = a.commands[i];
        if (a.readOnly && cmd._obj !== "get" && cmd._obj !== "batchMultiGet")
            fail("PS_AGENT", "只读命令只能查询属性。");
        var reply = executeJson(cmd);
        if (!a.readOnly && (!app.documents.length || app.activeDocument.id !== doc.id)) {
            try { app.activeDocument = doc; } catch (_) {}
            fail("PS_AGENT", "ps_batch_play 不能切换活动文档，请先用 ps_document(switchDocument) 切换，或改用支持跨文档的专用工具。");
        }
        results.push(actionResult(reply, false, 0));
    }
    return {results:results};
}

function expandFontTerms(query, queries) {
    var aliases = [
        ["宋体", ["song", "simsun", "nsimsun", "stsong", "ming", "serif", "思源宋", "华文宋", "方正书宋"]],
        ["衬线", ["serif", "song", "ming", "georgia", "times", "garamond", "baskerville", "didot", "bodoni", "playfair"]],
        ["黑体", ["hei", "yahei", "simhei", "pingfang", "dengxian", "sans", "gothic", "思源黑", "微软雅黑", "苹方", "冬青", "方正兰亭"]],
        ["无衬线", ["sans", "hei", "yahei", "pingfang", "helvetica", "arial", "inter", "roboto", "montserrat", "futura", "avenir", "gothic"]],
        ["楷体", ["kai", "kaiti", "stkaiti", "fangzhengkai", "楷"]],
        ["仿宋", ["fangsong", "stfangsong", "仿宋"]],
        ["圆体", ["yuan", "round", "rounded", "幼圆", "圆"]],
        ["手写", ["hand", "script", "brush", "cursive", "xing", "cao", "手写", "行楷", "行书", "毛笔"]],
        ["书法", ["brush", "calligraph", "xing", "cao", "kai", "li", "lishu", "隶书", "行书", "书法"]],
        ["等宽", ["mono", "consolas", "courier", "menlo", "fira", "jetbrains", "code"]]
    ];
    var raw = [], terms = [], seen = {};
    function pushTerm(t) {
        if (!t || seen[t]) return;
        seen[t] = true;
        terms.push(t);
    }
    if (query) {
        var parts = /[,，;；|、]/.test(query) ? query.split(/[,，;；|、]+/) : [query];
        for (var p = 0; p < parts.length; p++) {
            var s = String(parts[p]).replace(/^\s+|\s+$/g, "").toLowerCase();
            if (s) raw.push(s);
        }
    }
    if (queries && queries.length) {
        for (var q = 0; q < queries.length; q++) {
            var item = String(queries[q] || "").replace(/^\s+|\s+$/g, "").toLowerCase();
            if (item) raw.push(item);
        }
    }
    for (var i = 0; i < raw.length; i++) {
        var term = raw[i];
        pushTerm(term);
        for (var aIdx = 0; aIdx < aliases.length; aIdx++) {
            var label = aliases[aIdx][0], list = aliases[aIdx][1];
            if (term === label || term.indexOf(label) >= 0) {
                for (var k = 0; k < list.length; k++) pushTerm(list[k].toLowerCase());
            }
        }
    }
    return terms;
}

function listFonts(a) {
    var terms = expandFontTerms(a.query || "", a.queries), fonts = [], matched = 0;
    var all = app.fonts, total = all.length, limit = a.limit || 80;
    var group = a.groupByFamily === true;
    var familyMap = {}, familyOrder = [];
    for (var i = 0; i < total; i++) {
        var f = all[i], name = f.name || "", family = f.family || "", post = f.postScriptName || "";
        var nl = name.toLowerCase(), fl = family.toLowerCase(), pl = post.toLowerCase();
        if (terms.length) {
            var hit = false;
            for (var t = 0; t < terms.length; t++) {
                var term = terms[t];
                if (nl.indexOf(term) >= 0 || fl.indexOf(term) >= 0 || pl.indexOf(term) >= 0) { hit = true; break; }
            }
            if (!hit) continue;
        }
        matched++;
        if (group) {
            var key = family || name || post;
            if (!familyMap[key]) { familyMap[key] = []; familyOrder.push(key); }
            var dup = false;
            for (var s = 0; s < familyMap[key].length; s++) {
                if (familyMap[key][s].postScriptName === post) { dup = true; break; }
            }
            if (!dup) familyMap[key].push({style:f.style || "Regular", postScriptName:post});
        } else if (fonts.length < limit) {
            fonts.push({name:name, family:family, postScriptName:post, style:f.style});
        }
    }
    if (group) {
        var families = [];
        for (var fi = 0; fi < familyOrder.length && families.length < limit; fi++) {
            var fam = familyOrder[fi];
            families.push({family:fam, styles:familyMap[fam]});
        }
        return {total:total, matched:matched, familyCount:familyOrder.length, families:families};
    }
    return {total:total, matched:matched, fonts:fonts};
}

function documentAction(config) {
    var a = config.args, docs = [], found = null, i, d;
    if (a.action === "listDocuments" || a.action === "switchDocument") {
        for (i = 0; i < app.documents.length; i++) {
            d = app.documents[i];
            if (a.action === "listDocuments") {
                docs.push({id:d.id, name:d.name, width:px(d.width), height:px(d.height)});
            } else if (a.documentId ? d.id === a.documentId : d.name === a.name) {
                if (found) fail("PS_DOCUMENT", "有多个同名文档，请使用文档 ID。");
                found = d;
            }
        }
        if (a.action === "listDocuments")
            return {activeDocumentId:docs.length ? app.activeDocument.id : null, documents:docs};
        if (!found) fail("PS_DOCUMENT", "找不到要切换的文档，请核对文档 ID。");
        app.activeDocument = found;
        if (app.activeDocument.id !== found.id) fail("PS_DOCUMENT_CHANGED", "未能切换到目标文档。");
    } else {
        executeJson(config.command);
    }
    d = app.activeDocument;
    if (a.action === "resizeCanvas") return {documentId:d.id, width:px(d.width), height:px(d.height)};
    return {documentId:d.id, name:d.name, width:px(d.width), height:px(d.height), resolution:d.resolution};
}

function createShape(doc, config) {
    var a = config.args, base = doc.activeLayer;
    if (a.clipToLayer) base = ensureUnlockedLayer(doc, base);
    executeJson(config.command);
    var layer = doc.activeLayer;
    if (base && layer.id === base.id) fail("PS_LAYER", "未能创建形状图层。");
    if (a.clipToLayer && (base.typename === "LayerSet" || layer.parent.id !== base.parent.id))
        layer.move(base, ElementPlacement.PLACEBEFORE);
    if (a.name) layer.name = a.name;
    appearance(layer, a);
    return {layerId:layer.id, name:layer.name, kind:a.kind};
}

function placeImage(doc, a) {
    var file = new File(a.filePath);
    if (!file.exists) fail("PS_FILE", "找不到要置入的图片。");
    var base, box, i;
    if (a.clipToLayerId) {
        base = ensureUnlockedLayer(doc, getLayer(doc, a.clipToLayerId));
        doc.activeLayer = base;
        box = bounds(base.boundsNoEffects || base.bounds);
    }
    var previous = doc.activeLayer.id;
    var desc = new ActionDescriptor();
    desc.putPath(C("null"), file);
    desc.putEnumerated(C("FTcs"), C("QCSt"), C("Qcsa"));
    executeAction(S("placeEvent"), desc, DialogModes.NO);
    var layer = doc.activeLayer;
    if (layer.id === previous) fail("PS_LAYER", "未能置入图片。");
    if (base) {
        var siblings = base.parent.layers;
        for (i = 0; i < siblings.length; i++) if (siblings[i].id === base.id) break;
        if (i === 0 || siblings[i-1].id !== layer.id) layer.move(base, ElementPlacement.PLACEBEFORE);
    }
    var b = bounds(layer.bounds);
    var w = a.width || (box && box.width), h = a.height || (box && box.height);
    if (!b.width || !b.height || w === 0 || h === 0) fail("PS_LAYER", "置入图片或占位图层的边界为空。");
    if (w || h) {
        var sx = w ? w / b.width : h / b.height, sy = h ? h / b.height : sx;
        if (a.fitMode !== "stretch") sx = sy = a.fitMode === "cover" ? Math.max(sx,sy) : Math.min(sx,sy);
        layer.resize(100 * sx, 100 * sy, AnchorPosition.MIDDLECENTER);
    }
    b = bounds(layer.bounds);
    var x = a.x !== undefined ? a.x : box && box.x;
    var y = a.y !== undefined ? a.y : box && box.y;
    var dx = x === undefined ? 0 : x - b.x + ((w || b.width) - b.width) / 2;
    var dy = y === undefined ? 0 : y - b.y + ((h || b.height) - b.height) / 2;
    if (dx || dy) layer.translate(dx, dy);
    if (a.name) layer.name = a.name;
    if (base) layer.grouped = true;
    appearance(layer, a);
    return {layerId:layer.id, name:layer.name};
}

function exportDocument(doc, a) {
    var file = new File(a.outputPath), copy;
    if (!file.parent.exists) fail("PS_FILE", "导出目录不存在。");
    if (file.exists && a.overwrite !== true)
        fail("PS_FILE_EXISTS", "目标文件已存在，请更换路径或确认后设置 overwrite: true。");
    try {
        if ((a.format === "jpg" || a.format === "webp") && doc.bitsPerChannel === BitsPerChannelType.SIXTEEN) {
            copy = doc.duplicate();
            copy.bitsPerChannel = BitsPerChannelType.EIGHT;
        }
        saveAgentCopy(copy || doc, a, file);
    } finally {
        if (copy) copy.close(SaveOptions.DONOTSAVECHANGES);
    }
    if (!file.exists) fail("PS_FILE", "未在指定路径找到导出文件，请检查路径和格式。");
    return {outputPath:a.outputPath, format:a.format, documentId:doc.id};
}

function saveAgentCopy(doc, a, file) {
    var options, quality = a.quality || 92;
    if (a.format === "webp") {
        var desc = new ActionDescriptor(), format = new ActionDescriptor();
        format.putEnumerated(S("compression"), S("WebPCompression"), S("compressionLossy"));
        format.putInteger(S("quality"), quality);
        format.putBoolean(S("includeXMPData"), false);
        format.putBoolean(S("includeEXIFData"), false);
        format.putBoolean(S("includePsExtras"), false);
        desc.putObject(C("As  "), S("WebPFormat"), format);
        desc.putPath(C("In  "), file);
        desc.putBoolean(C("Cpy "), true);
        executeAction(C("save"), desc, DialogModes.NO);
    } else {
        if (a.format === "jpg") {
            options = new JPEGSaveOptions();
            options.quality = Math.round(quality * 12 / 100);
        } else if (a.format === "png") {
            options = new PNGSaveOptions();
        } else if (a.format === "psd") {
            options = new PhotoshopSaveOptions();
            options.layers = true;
        } else fail("PS_FILE", "不支持的导出格式。");
        doc.saveAs(file, options, true, Extension.LOWERCASE);
    }
}

function collectLayerIds(layers, ids) {
    for (var i = 0; i < layers.length; i++) {
        var layer = layers[i];
        ids.push(layer.id);
        if (layer.typename === "LayerSet") collectLayerIds(layer.layers, ids);
    }
    return ids;
}

function turnClipped(layer) {
    var ref = new ActionReference();
    ref.putIdentifier(C("Lyr "), layer.id);
    var desc = executeActionGet(ref);
    return desc.hasKey(S("group")) ? desc.getBoolean(S("group")) : !!layer.grouped;
}

function turnLayers(layers) {
    var result = [];
    for (var i = 0; i < layers.length; i++) {
        var layer = layers[i];
        result.push({id:layer.id, group:layer.typename === "LayerSet", clipped:turnClipped(layer)});
    }
    return result;
}

function checkTurnLayers(layers, expected) {
    if (layers.length !== expected.length) fail("PS_LAYER", "图层数量已变化。");
    for (var i = 0; i < layers.length; i++) {
        if (layers[i].id !== expected[i].id || turnClipped(layers[i]) !== expected[i].clipped)
            fail("PS_LAYER", "图层顺序或剪贴关系已变化。");
    }
}

function groupTurn(doc, a) {
    // Revalidate the entire stack after the round trip to the Desktop planner.
    checkTurnLayers(doc.layers, a.roots);
    for (var i = 0; i < a.commands.length; i++) executeJson(a.commands[i]);
    var group = doc.activeLayer;
    if (group.typename !== "LayerSet") fail("PS_LAYER", "未能创建图层组。");
    group.name = a.name;
    if (turnClipped(group) !== a.clipGroup)
        executeJson({_obj:a.clipGroup ? "groupEvent" : "ungroup", _target:[{_ref:"layer", _id:group.id}]});
    if (a.clipGroup) {
        // Photoshop may release only the bottom child when grouping a clipped stack.
        for (i = 0; i < group.layers.length; i++) {
            var child = group.layers[i], expected = a.children[i];
            if (expected && expected.id === child.id && !expected.clipped && turnClipped(child))
                executeJson({_obj:"ungroup", _target:[{_ref:"layer", _id:child.id}]});
        }
    }
    group.blendMode = BlendMode.PASSTHROUGH;
    a.outer[a.first].id = group.id;
    checkTurnLayers(group.layers, a.children);
    checkTurnLayers(doc.layers, a.outer);
    return {grouped:true, layerId:group.id};
}

function transformTool(doc, config) {
    if (selectionBounds(doc)) fail("PS_SELECTION", "图层变换前请先取消选区。");
    var a = config.args, layer = getLayer(doc, a.layerId);
    doc.activeLayer = layer;
    layer = a.duplicate === false ? ensureUnlockedLayer(doc, layer) : layer.duplicate();
    doc.activeLayer = layer;
    if (a.name) layer.name = a.name;
    executeJson(config.command);
    return {layerId:layer.id, bounds:bounds(layer.bounds), duplicated:a.duplicate !== false};
}

function frequencyTool(doc, a) {
    var info = snapshot(doc);
    if (info.selection) fail("PS_SELECTION", "分频前请先取消选区。");
    if (!info.rgb || info.depth === 32) fail("PS_DEPTH", "分频需要 RGB 8 位或 16 位文档。");
    var low = stampVisibleLayer(doc, "Work · 低频色调");
    var high = low.duplicate();
    high.name = "Work · 高频纹理";
    doc.activeLayer = low;
    low.applyGaussianBlur(a.radius);
    doc.activeLayer = high;
    var sixteen = info.depth === 16;
    executeJson({_obj:"applyImageEvent","with":{_obj:"calculation",
        to:[{_ref:"channel",_enum:"channel",_value:"RGB"},{_ref:"layer",_id:low.id}],
        calculation:{_enum:"calculationType",_value:sixteen?"add":"subtract"},
        invert:sixteen,scale:2,offset:sixteen?0:128}});
    high.blendMode = BlendMode.LINEARLIGHT;
    return {layerIds:[high.id,low.id],highId:high.id,lowId:low.id,radius:a.radius};
}

var agentTask;
function agentInHistory() {
    var config = agentTask.config, doc = agentTask.doc;
    try {
        if (config.action === "group_turn") agentTask.result = groupTurn(doc, config.args);
        else if (config.action === "transform") agentTask.result = transformTool(doc, config);
        else if (config.action === "frequency_separation") agentTask.result = frequencyTool(doc, config.args);
        else if (config.action === "add_adjustment_layer") agentTask.result = addAdjustment(doc, config.args);
        else if (config.action === "edit_adjustment_layer") agentTask.result = editAdjustment(doc, config.args);
        else if (config.action === "camera_raw") agentTask.result = cameraRaw(doc, config.args);
        else if (config.action === "apply_filter") agentTask.result = applyFilter(doc, config.args);
        else if (config.action === "play_action") agentTask.result = playAction(doc, config.args);
        else if (config.action === "selection_mask") agentTask.result = selectionMask(doc, config.args);
        else if (config.action === "layer_style") agentTask.result = layerStyle(doc, config.args);
        else if (config.action === "match_color") agentTask.result = matchLayers(doc, config);
        else if (config.action === "edit_text_layer") agentTask.result = editText(doc, config.args);
        else if (config.action === "manage_layer") agentTask.result = manageLayer(doc, config.args);
        else if (config.action === "batch_layers") agentTask.result = batchLayers(doc, config.args);
        else if (config.action === "document") agentTask.result = documentAction(config);
        else if (config.action === "create_shape") agentTask.result = createShape(doc, config);
        else if (config.action === "place_image") agentTask.result = placeImage(doc, config.args);
        else if (config.action === "batch_play") agentTask.result = batchPlay(doc, config.args);
    } catch (error) { agentTask.error = error; }
}

function agentDispatch(config) {
    if (config.action !== "turn_layers" && config.action !== "group_turn") return agentOperation(config);
    var previous = app.documents.length ? app.activeDocument : null;
    try {
        for (var i = 0; i < app.documents.length; i++) {
            if (app.documents[i].id !== config.documentId) continue;
            app.activeDocument = app.documents[i];
            return agentOperation(config);
        }
        fail("PS_DOCUMENT_CHANGED", "本轮文档已关闭。");
    } finally {
        if (previous && app.activeDocument !== previous) app.activeDocument = previous;
    }
}

function agentOperation(config) {
    var a = config.args;
    if (config.action === "snapshot_create" || config.action === "snapshot_restore") return agentSnapshot(config);
    if (config.action === "list_actions") return listActions();
    if (config.action === "list_fonts") return listFonts(a);
    if (config.action === "document" && /^(create|switchDocument|listDocuments)$/.test(a.action))
        return documentAction(config);
    if (!app.documents.length && config.action === "batch_play" && a.readOnly && config.documentId === undefined)
        return batchPlay(null, a);
    if (!app.documents.length && config.documentId !== undefined)
        fail("PS_DOCUMENT_CHANGED", "本轮文档已关闭。");
    if (!app.documents.length) fail("PS_DOCUMENT","请先打开 Photoshop 文档。");
    var doc = app.activeDocument;
    if (config.documentId !== undefined && activeId("document") !== config.documentId)
        fail("PS_DOCUMENT_CHANGED", "活动文档已切换，请回到本轮原文档。");
    if (config.action === "turn_layers") return turnLayers(doc.layers);
    if (config.action === "scene_inspect") return inspectScene(doc);
    if (config.action === "batch_play" && a.readOnly) return batchPlay(doc, a);
    if (config.action === "export_document") return exportDocument(doc, a);
    if (config.action === "capture_preview") {
        var preview = previewImage(doc, config.image, a.layerId, false, a.selection, a.region, a.maxSide);
        preview.documentId = activeId("document");
        return preview;
    }
    if (config.action === "match_samples") {
        var source = snapshot(doc);
        if (a.referenceDocumentId !== undefined && a.referenceDocumentId !== doc.id) {
            var refDoc = null;
            for (var rd = 0; rd < app.documents.length; rd++) {
                if (app.documents[rd].id === a.referenceDocumentId) { refDoc = app.documents[rd]; break; }
            }
            if (!refDoc) fail("PS_DOCUMENT", "找不到指定的参考文档，请核对 referenceDocumentId。");
            var clip = a.targetLayerId !== undefined;
            var targetId = a.targetLayerId || (doc.layers.length ? doc.layers[0].id : source.layerIds[0]);
            previewImage(doc, config.image, clip ? targetId : null, false, false);
            previewImage(refDoc, config.reference, a.referenceLayerId || null, false, false);
            app.activeDocument = doc;
            return {
                document:source, targetLayerId:targetId, crossDoc:true, clipToLayer:clip,
                referenceDocumentId:refDoc.id, referenceDocumentName:refDoc.name
            };
        }
        var id = a.targetLayerId || source.layerIds[0];
        if (id === a.referenceLayerId) fail("PS_LAYER", "目标层和参考层不能相同。");
        previewImage(doc, config.image, id, false, false);
        previewImage(doc, config.reference, a.referenceLayerId || id, !a.referenceLayerId, false);
        return {document:source, targetLayerId:id};
    }
    var before = doc.activeHistoryState;
    agentTask = {doc:doc, config:config};
    try {
        doc.suspendHistory("Comfdex · AI Agent", "agentInHistory()");
        if (agentTask.error) throw agentTask.error;
        if (!agentTask.result) fail("PS_AGENT", "未能执行 Photoshop 操作。");
        return agentTask.result;
    } catch (error) {
        try { doc.activeHistoryState = before; }
        catch (_) { fail("PS_ROLLBACK", "本次操作未能撤销，请检查图层或回退到本轮基线。"); }
        throw error;
    } finally { agentTask = null; }
}

function dispatch(config) {
    if (config.args) return agentDispatch(config);
    if (config.action === "inspect")
        return { version: app.version, document: app.documents.length ? snapshot(app.activeDocument) : null };
    if (config.action === "capture") return capture(config);
    if (config.action === "write") return write(config);
    if (config.action === "write_layers") return writeLayers(config);
    if (config.action === "open") { app.open(new File(config.image)); return true; }
    if (config.action === "decode") {
        var previous = app.documents.length ? app.activeDocument : null;
        var input;
        try {
            input = app.open(new File(config.image));
            normalize(input, true);
            png(input, config.output);
            return true;
        } finally {
            if (input) input.close(SaveOptions.DONOTSAVECHANGES);
            if (previous) app.activeDocument = previous;
        }
    }
    fail("PS_BRIDGE", "未知的 Photoshop 操作。");
}

var dialogs = app.displayDialogs;
var rulers = app.preferences.rulerUnits;
var result;
try {
    app.displayDialogs = DialogModes.NO;
    app.preferences.rulerUnits = Units.PIXELS;
    result = { value: dispatch(comfdex) };
} catch (error) {
    result = { error: { code: error.code || "PS_BRIDGE", message: String(error.message || error) } };
} finally {
    app.displayDialogs = dialogs;
    app.preferences.rulerUnits = rulers;
}
var reply = new File(comfdex.reply);
reply.encoding = "UTF-8";
if (reply.open("w")) { reply.write(stringify(result)); reply.close(); }
