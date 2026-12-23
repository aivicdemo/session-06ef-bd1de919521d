import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, GetCommand } from "@aws-sdk/lib-dynamodb";

export type Role = "admin" | "operator" | "viewer";

export const ROLE_PERMISSIONS: Record<Role, { read: boolean; write: boolean; bulk: boolean; delete: boolean }> = {
  admin: { read: true, write: true, bulk: true, delete: true },
  operator: { read: true, write: true, bulk: true, delete: false },
  viewer: { read: true, write: false, bulk: false, delete: false },
};

const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));

/**
 * 認証済みユーザーのロールを DynamoDB の利用者プロフィールから解決する
 * 利用者プロフィールは pk="USER#<userId>" / sk="PROFILE" で格納されている前提
 */
export async function resolveRole(userId: string): Promise<Role | null> {
  const res = await docClient.send(
    new GetCommand({
      TableName: process.env.MAIN_TABLE,
      Key: { pk: `USER#${userId}`, sk: "PROFILE" },
    })
  );
  const item = res.Item as { role?: string; 有効フラグ?: boolean } | undefined;
  if (!item || item.有効フラグ === false) return null;
  const role = item.role as Role | undefined;
  if (role === "admin" || role === "operator" || role === "viewer") return role;
  return null;
}

export function can(role: Role, action: "read" | "write" | "bulk" | "delete"): boolean {
  return ROLE_PERMISSIONS[role][action];
}