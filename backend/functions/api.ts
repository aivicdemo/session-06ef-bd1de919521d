import { APIGatewayProxyEventV2, APIGatewayProxyResultV2 } from "aws-lambda";
import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  ScanCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
  DeleteCommand,
  BatchWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { resolveRole, can, Role } from "./rbac";

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
const TABLE = process.env.MAIN_TABLE as string;

/** テーブルのインデックス名 → DynamoDB上のエンティティ種別 */
const TABLES: Record<string, string> = {
  "1": "利用者プロフィール",
  "2": "保護者",
  "3": "講師",
  "4": "生徒",
  "5": "振替授業の依頼",
  "6": "空き枠",
  "7": "振替候補",
  "8": "振替授業",
  "9": "講師の予定",
  "10": "前日の振替授業一覧",
  "11": "未対応項目",
  "12": "担当生徒の欠席・振替変動",
  "13": "前回の様子・保護者への伝達内容",
  "14": "月謝入金",
  "15": "体験後の案内",
  "16": "体験授業の生徒・保護者",
};

const VALID_TABLE_IDS = Object.keys(TABLES);
const BULK_CHUNK = 25;

function json(status: number, body: unknown): APIGatewayProxyResultV2 {
  return {
    statusCode: status,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

function parseBody(raw: string | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : null;
  } catch {
    return null;
  }
}

async function writeAudit(
  userId: string,
  action: string,
  entity: string,
  targetId: string,
  detail?: string
): Promise<void> {
  const now = new Date().toISOString();
  await docClient.send(
    new PutCommand({
      TableName: TABLE,
      Item: {
        pk: "AUDIT",
        sk: `${now}#${crypto.randomUUID()}`,
        userId,
        action,
        entity,
        targetId,
        detail: detail ?? "",
        createdAt: now,
      },
    })
  );
}

function tableKey(tableId: string, id: string) {
  return { pk: `${TABLES[tableId]}#${id}`, sk: "RECORD" };
}

export const handler = async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyResultV2> => {
  try {
    const userId = event.requestContext.authorizer?.jwt?.claims?.sub as string | undefined;
    if (!userId) return json(403, { message: "認証されていません" });

    const role = (await resolveRole(userId)) as Role | null;
    if (!role) return json(403, { message: "利用権限がありません" });

    const method = event.requestContext.http.method;
    const path = event.requestContext.http.path;
    const pathParameters = event.pathParameters ?? {};
    const tableId = pathParameters.tableId;
    const id = pathParameters.id;
    const now = new Date().toISOString();

    // ---- 一括インポート: POST /api/{tableIndex}/bulk ----
    if (method === "POST" && path.endsWith("/bulk")) {
      if (!tableId || !TABLES[tableId]) return json(400, { message: "不正なテーブルIDです" });
      if (!can(role, "bulk")) return json(403, { message: "一括インポートの権限がありません" });

      const body = parseBody(event.body);
      if (!body || !Array.isArray(body.items)) {
        return json(400, { message: "items 配列が必要です" });
      }
      const items = body.items as Record<string, unknown>[];
      if (items.length === 0) return json(400, { message: "items が空です" });
      if (items.length > 5000) return json(400, { message: "一度に登録できるのは5000件までです" });

      const entity = TABLES[tableId];
      const prepared = items.map((raw) => {
        const newId = crypto.randomUUID();
        return {
          pk: `${entity}#${newId}`,
          sk: "RECORD",
          id: newId,
          ...raw,
          createdAt: now,
          updatedAt: now,
        };
      });

      let imported = 0;
      let failed = 0;
      const errors: string[] = [];

      for (let i = 0; i < prepared.length; i += BULK_CHUNK) {
        const chunk = prepared.slice(i, i + BULK_CHUNK);
        try {
          let requestItems: Record<string, { PutRequest: { Item: unknown } }[]> = {
            [TABLE]: chunk.map((Item) => ({ PutRequest: { Item } })),
          };
          // 未処理アイテムのリトライ（最大3回）
          for (let attempt = 0; attempt < 3 && requestItems[TABLE]?.length; attempt++) {
            const res = await docClient.send(new BatchWriteCommand({ RequestItems: requestItems }));
            requestItems = (res.UnprocessedItems ?? {}) as typeof requestItems;
          }
          const leftover = requestItems[TABLE]?.length ?? 0;
          imported += chunk.length - leftover;
          failed += leftover;
          if (leftover > 0) errors.push(`chunk ${i / BULK_CHUNK}: ${leftover}件が未処理`);
        } catch (e) {
          failed += chunk.length;
          errors.push(`chunk ${i / BULK_CHUNK}: ${(e as Error).message}`);
        }
      }

      await writeAudit(userId, "BULK_IMPORT", entity, "-", `imported=${imported} failed=${failed}`);
      return json(200, { imported, failed, errors });
    }

    // ---- 以降はテーブル単位のCRUD: /api/{tableIndex}[/{id}] ----
    if (!tableId || !TABLES[tableId]) return json(400, { message: "不正なテーブルIDです" });
    const entity = TABLES[tableId];

    // 一覧取得
    if (method === "GET" && !id) {
      if (!can(role, "read")) return json(403, { message: "参照権限がありません" });
      const res = await docClient.send(
        new ScanCommand({
          TableName: TABLE,
          FilterExpression: "begins_with(pk, :prefix) AND sk = :sk",
          ExpressionAttributeValues: { ":prefix": `${entity}#`, ":sk": "RECORD" },
        })
      );
      return json(200, { items: res.Items ?? [], count: res.Count ?? 0 });
    }

    // 詳細取得
    if (method === "GET" && id) {
      if (!can(role, "read")) return json(403, { message: "参照権限がありません" });
      const res = await docClient.send(new GetCommand({ TableName: TABLE, Key: tableKey(tableId, id) }));
      if (!res.Item) return json(404, { message: "対象が見つかりません" });
      return json(200, res.Item);
    }

    // 登録
    if (method === "POST" && !id) {
      if (!can(role, "write")) return json(403, { message: "登録権限がありません" });
      const body = parseBody(event.body);
      if (!body) return json(400, { message: "リクエストボディが不正です" });
      const newId = crypto.randomUUID();
      const item = { pk: `${entity}#${newId}`, sk: "RECORD", id: newId, ...body, createdAt: now, updatedAt: now, createdBy: userId };
      await docClient.send(new PutCommand({ TableName: TABLE, Item: item }));
      await writeAudit(userId, "CREATE", entity, newId);
      return json(201, item);
    }

    // 更新
    if ((method === "PUT" || method === "PATCH") && id) {
      if (!can(role, "write")) return json(403, { message: "更新権限がありません" });
      const body = parseBody(event.body);
      if (!body || Object.keys(body).length === 0) return json(400, { message: "更新内容がありません" });

      const exists = await docClient.send(new GetCommand({ TableName: TABLE, Key: tableKey(tableId, id) }));
      if (!exists.Item) return json(404, { message: "対象が見つかりません" });

      const names: Record<string, string> = { "#u": "updatedAt" };
      const values: Record<string, unknown> = { ":u": now };
      const sets: string[] = ["#u = :u"];
      Object.entries(body).forEach(([k, v], i) => {
        if (k === "pk" || k === "sk" || k === "id" || k === "createdAt") return;
        names[`#k${i}`] = k;
        values[`:v${i}`] = v;
        sets.push(`#k${i} = :v${i}`);
      });

      const res = await docClient.send(
        new UpdateCommand({
          TableName: TABLE,
          Key: tableKey(tableId, id),
          UpdateExpression: `SET ${sets.join(", ")}`,
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: values,
          ReturnValues: "ALL_NEW",
        })
      );
      await writeAudit(userId, "UPDATE", entity, id, JSON.stringify(Object.keys(body)));
      return json(200, res.Attributes);
    }

    // 削除
    if (method === "DELETE" && id) {
      if (!can(role, "delete")) return json(403, { message: "削除権限がありません" });
      const exists = await docClient.send(new GetCommand({ TableName: TABLE, Key: tableKey(tableId, id) }));
      if (!exists.Item) return json(404, { message: "対象が見つかりません" });
      await docClient.send(new DeleteCommand({ TableName: TABLE, Key: tableKey(tableId, id) }));
      await writeAudit(userId, "DELETE", entity, id);
      return json(204, {});
    }

    return json(400, { message: "不正なリクエストです" });
  } catch (err) {
    console.error(err);
    return json(500, { message: "サーバー内部エラーが発生しました" });
  }
};