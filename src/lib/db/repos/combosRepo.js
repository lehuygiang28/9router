import { v4 as uuidv4 } from "uuid";
import { parseModelWeights, realignWeights } from "open-sse/services/comboWeights.js";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";

export const modelWeightsColumn = (modelWeights) => (modelWeights ? stringifyJson(modelWeights) : null);

function rowToCombo(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    models: parseJson(row.models, []),
    modelWeights: parseJson(row.modelWeights, null),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function getCombos() {
  const db = await getAdapter();
  const rows = await db.all(`SELECT * FROM combos ORDER BY createdAt ASC`);
  return rows.map(rowToCombo);
}

export async function getComboById(id) {
  const db = await getAdapter();
  const row = await db.get(`SELECT * FROM combos WHERE id = ?`, [id]);
  return rowToCombo(row);
}

export async function getComboByName(name) {
  const db = await getAdapter();
  const row = await db.get(`SELECT * FROM combos WHERE name = ?`, [name]);
  return rowToCombo(row);
}

export async function createCombo(data) {
  const db = await getAdapter();
  const now = new Date().toISOString();
  const combo = {
    id: uuidv4(),
    name: data.name,
    kind: data.kind || null,
    models: data.models || [],
    modelWeights: data.modelWeights || null,
    createdAt: now,
    updatedAt: now,
  };
  await db.run(
    `INSERT INTO combos(id, name, kind, models, modelWeights, createdAt, updatedAt) VALUES(?, ?, ?, ?, ?, ?, ?)`,
    [combo.id, combo.name, combo.kind, stringifyJson(combo.models), modelWeightsColumn(combo.modelWeights), combo.createdAt, combo.updatedAt]
  );
  return combo;
}

function rejectComboWrite(message) {
  const error = new Error(message);
  error.status = 400;
  throw error;
}

export async function updateCombo(id, data) {
  const db = await getAdapter();
  let result = null;
  await db.transaction(async () => {
    const row = await db.get(`SELECT * FROM combos WHERE id = ?`, [id]);
    if (!row) return;
    const current = rowToCombo(row);
    if (data.models !== undefined && !Array.isArray(data.models)) {
      rejectComboWrite("models must be an array");
    }
    const models = data.models === undefined ? (current.models || []) : data.models;
    let modelWeights;
    if (data.modelWeights !== undefined) {
      const parsed = parseModelWeights(models, data.modelWeights);
      if (!parsed.ok) rejectComboWrite(parsed.error);
      modelWeights = parsed.value;
    } else if (data.models !== undefined) {
      modelWeights = realignWeights(current.models, current.modelWeights, models);
    } else {
      modelWeights = current.modelWeights;
    }
    if (models.length === 0) modelWeights = null;
    const merged = {
      ...current,
      ...data,
      models,
      modelWeights,
      updatedAt: new Date().toISOString(),
    };
    await db.run(
      `UPDATE combos SET name = ?, kind = ?, models = ?, modelWeights = ?, updatedAt = ? WHERE id = ?`,
      [merged.name, merged.kind, stringifyJson(merged.models), modelWeightsColumn(merged.modelWeights), merged.updatedAt, id]
    );
    result = merged;
  });
  return result;
}

export async function deleteCombo(id) {
  const db = await getAdapter();
  const res = await db.run(`DELETE FROM combos WHERE id = ?`, [id]);
  return (res?.changes ?? 0) > 0;
}
