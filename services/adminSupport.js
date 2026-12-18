const { createHash } = require("node:crypto");
const { getAccess, requirePermission, fail } = require("./employeeAccess");
const { pagination } = require("./adminDrivers");

const states = {
  open: "Open",
  in_progress: "In Progress",
  resolved: "Resolved",
  closed: "Closed",
};
const priorities = ["Low", "Medium", "High", "Urgent", "Emergency"];
const services = [
  "Rider Support",
  "Driver Support",
  "Food Delivery",
  "Courier Service",
  "Grocery Delivery",
];
const reject = (message = "Invalid support request.") => {
  throw fail(400, message);
};
function choice(value, options, fallback) {
  if (value === undefined && fallback !== undefined) return fallback;
  if (!options.includes(value)) reject();
  return value;
}
function day(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    reject("Invalid date.");
  const ms = Date.parse(value + "T00:00:00+05:00");
  if (
    !Number.isFinite(ms) ||
    new Date(ms + 18000000).toISOString().slice(0, 10) !== value
  )
    reject("Invalid date.");
  return ms;
}
function filters(q) {
  const paging = pagination(q);
  const status = choice(q.status, ["all", ...Object.keys(states)], "all");
  const source = choice(q.source, ["all", "complaint", "ticket"], "all");
  const priority = choice(
    q.priority,
    ["all", "unassigned", ...priorities],
    "all",
  );
  const sort = choice(
    q.sort,
    ["newest", "oldest", "updated", "priority"],
    "newest",
  );
  const dateKey = choice(q.date, ["created_at", "updated_at"], "created_at");
  const where = [],
    args = [];
  const add = (sql, ...values) => {
    where.push(sql);
    args.push(...values);
  };
  for (const field of ["q", "category"])
    if (
      q[field] !== undefined &&
      (typeof q[field] !== "string" || q[field].length > 100)
    )
      reject();
  if (q.q?.trim()) {
    const raw = q.q.trim().replace(/^#(?=\d)/, "");
    const like = "%" + raw.replace(/[=%_]/g, (v) => "=" + v) + "%";
    const fields = [
      "ticket_number",
      "CAST(id AS CHAR)",
      "CAST(user_id AS CHAR)",
      "name",
      "phone",
      "category",
      "message",
    ];
    const terms = fields.map((f) => f + " LIKE ? ESCAPE '='");
    const values = fields.map(() => like);
    if (/^[+\d() -]+$/.test(raw) && raw.replace(/\D/g, "").length >= 5) {
      terms.push("REGEXP_REPLACE(phone,'[^0-9]','') LIKE ?");
      values.push(
        "%" +
          raw.replace(/\D/g, "").replace(/^(0092|92|0)(?=3\d{9}$)/, "") +
          "%",
      );
    }
    add("(" + terms.join(" OR ") + ")", ...values);
  }
  if (source !== "all") add("source=?", source);
  if (priority === "unassigned") add("priority IS NULL");
  else if (priority !== "all") add("priority=?", priority);
  if (q.category) add("category=?", q.category);
  if (q.from) add(dateKey + ">=?", day(q.from));
  if (q.to) add(dateKey + "<?", day(q.to) + 86400000);
  if (q.from && q.to && q.from > q.to)
    reject("Start date must be before or equal to end date.");
  const order = {
    newest: "created_at DESC",
    oldest: "created_at ASC",
    updated: "updated_at DESC",
    priority:
      "FIELD(priority,'Low','Medium','High','Urgent','Emergency') DESC, created_at DESC",
  }[sort];
  return { ...paging, status, order, args, where };
}
async function schema(pool) {
  const [rows] = await pool.query(
    "SELECT TABLE_NAME AS tbl,COLUMN_NAME AS col FROM information_schema.columns WHERE table_schema=DATABASE() AND table_name IN ('complaints','support_tickets')",
  );
  const cols = new Set(
    rows.filter((r) => r.tbl === "complaints").map((r) => r.col),
  );
  const pick = (...names) => names.find((k) => cols.has(k));
  const id = pick("id", "complaint_id", "Complaint_ID_Pk");
  if (!id) throw fail(503, "Complaint storage unavailable.");
  const created = pick("created_at", "CreatedAt", "created_on", "submitted_at");
  const updated = pick("updated_at");
  const status = pick("status", "complaint_status");
  const tickets = rows.some((r) => r.tbl === "support_tickets");
  const timestamp = (col) =>
    col ? "UNIX_TIMESTAMP(c." + col + ") * 1000" : "NULL";
  const union =
    `SELECT 'complaint' AS source,c.${id} AS id,CONCAT('APP-',c.${id}) AS ticket_number,
          c.user_id,c.full_name AS name,c.mobile_number AS phone,c.category,c.issue_description AS message,
          NULL AS priority, ${status ? "c." + status : "'submitted'"} AS status,
          ${timestamp(created)} AS created_at,${timestamp(updated)} AS updated_at,
          NULL AS closed_at,NULL AS closed_by,NULL AS created_by,NULL AS staff_user_id,NULL AS franchise_id
          FROM complaints c` +
    (tickets
      ? ` UNION ALL SELECT 'ticket',id,ticket_number,user_id,full_name,mobile_number,
          service_type,issue_description,priority,status,UNIX_TIMESTAMP(created_at)*1000,UNIX_TIMESTAMP(updated_at)*1000,
          UNIX_TIMESTAMP(closed_at)*1000,closed_by,created_by,staff_user_id,franchise_id FROM support_tickets`
      : "");
  const from = `(SELECT records.*, CASE LOWER(TRIM(status))
        WHEN 'in progress' THEN 'in_progress' WHEN 'in_progress' THEN 'in_progress'
        WHEN 'resolved' THEN 'resolved' WHEN 'closed' THEN 'closed' ELSE 'open' END AS state
        FROM (${union}) records) inbox`;
  return { from, id, status, updated, tickets };
}
function identityInput(body) {
  if (
    !body ||
    typeof body.phone !== "string" ||
    typeof body.cnic !== "string" ||
    !/^[+0-9 -]{10,20}$/.test(body.phone) ||
    !/^\d{5}-?\d{7}-?\d$/.test(body.cnic)
  )
    reject("Enter a valid mobile number and 13-digit CNIC.");
  const phone = body.phone.replace(/[ -]/g, "").replace(/^(?:\+?92|0092)/, "0");
  if (!/^03\d{9}$/.test(phone))
    reject("Enter a valid Pakistani mobile number.");
  return [phone.slice(1), body.cnic.replace(/-/g, "")];
}
async function identify(conn, body) {
  const [mobile, cnic] = identityInput(body);
  const [rows] = await conn.query(
    `SELECT u.User_ID_Pk AS user_id,u.User_Name AS name FROM users u
        WHERE COALESCE(u.AccountDeleted,0)=0 AND LOWER(TRIM(COALESCE(u.Role,''))) IN ('rider','user','customer','driver','')
        AND ((RIGHT(REGEXP_REPLACE(u.Mobile,'[^0-9]',''),10)=? AND REPLACE(u.Cnic,'-','')=?)
        OR EXISTS (SELECT 1 FROM drivers d WHERE d.User_ID_FK=u.User_ID_Pk AND RIGHT(REGEXP_REPLACE(d.phone,'[^0-9]',''),10)=? AND REPLACE(d.cnic,'-','')=?))
        LIMIT 2`,
    [mobile, cnic, mobile, cnic],
  );
  if (rows.length !== 1)
    throw fail(422, "No unique active account matches these details.");
  return { ...rows[0], user_id: Number(rows[0].user_id), phone: "0" + mobile };
}
function createAdminSupport(pool) {
  let cached;
  const metadata = () =>
    (cached ||= schema(pool).catch((err) => {
      cached = null;
      throw err;
    }));
  async function write(actor, action, fn) {
    const conn = await pool.getConnection();
    try {
      await conn.beginTransaction();
      requirePermission(
        await getAccess(conn, actor, { lock: true }),
        "support",
        action,
      );
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (err) {
      await conn.rollback().catch(() => {});
      throw err;
    } finally {
      conn.release();
    }
  }
  return {
    async list(query = {}) {
      const { page, limit, offset, status, where, args, order } =
        filters(query);
      const { from, tickets, status: column, updated } = await metadata();
      const conn = await pool.getConnection();
      try {
        const base = where.length ? "WHERE " + where.join(" AND ") : "";
        const [counts] = await conn.query(
          `SELECT COUNT(*) AS total,state FROM ${from} ${base} GROUP BY state`,
          args,
        );
        const summary = {
          all: 0,
          open: 0,
          in_progress: 0,
          resolved: 0,
          closed: 0,
        };
        for (const row of counts) {
          summary.all += Number(row.total);
          if (Object.hasOwn(states, row.state))
            summary[row.state] = Number(row.total);
        }
        const [categories] = await conn.query(
          "SELECT DISTINCT category FROM complaints WHERE category<>''" +
            (tickets
              ? " UNION SELECT DISTINCT service_type FROM support_tickets WHERE service_type<>''"
              : "") +
            " ORDER BY category",
        );
        if (status !== "all") {
          where.push("state=?");
          args.push(status);
        }
        const [queries] = await conn.query(
          `SELECT * FROM ${from} ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ${order},source,id DESC LIMIT ? OFFSET ?`,
          [...args, limit, offset],
        );
        for (const row of queries)
          for (const key of ["created_at", "updated_at", "closed_at"])
            if (row[key] != null) row[key] = Number(row[key]);
        const total = summary[status];
        return {
          queries,
          summary,
          categories: categories.map((c) => c.category),
          capabilities: {
            tickets,
            complaint_status: Boolean(column && updated),
          },
          pagination: {
            page,
            limit,
            total,
            totalPages: Math.ceil(total / limit),
          },
        };
      } finally {
        conn.release();
      }
    },
    verify(actor, body) {
      return write(actor, "can_add", (conn) => identify(conn, body));
    },
    async create(actor, body) {
      const service = choice(body?.service, services);
      const priority = choice(body.priority, priorities);
      if (
        typeof body.message !== "string" ||
        !body.message.trim() ||
        body.message.length > 5000 ||
        typeof body.request_id !== "string" ||
        !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(
          body.request_id,
        )
      )
        reject();
      if (!(await metadata()).tickets)
        throw fail(503, "Ticket storage unavailable.");
      return write(actor, "can_add", async (conn) => {
        const user = await identify(conn, body);
        if (Number(user.user_id) !== body.user_id)
          throw fail(409, "Verify this account again.");
        const number =
          "GR-" +
          createHash("sha256")
            .update(actor + ":" + body.request_id)
            .digest("hex")
            .slice(0, 17)
            .toUpperCase();
        const values = [
          number,
          user.user_id,
          user.name,
          user.phone,
          service,
          priority,
          body.message.trim(),
          actor,
        ];
        try {
          await conn.query(
            "INSERT INTO support_tickets (ticket_number,user_id,full_name,mobile_number,service_type,priority,issue_description,created_by) VALUES (?,?,?,?,?,?,?,?)",
            values,
          );
        } catch (err) {
          if (err.code !== "ER_DUP_ENTRY") throw err;
          const [same] = await conn.query(
            "SELECT id FROM support_tickets WHERE ticket_number=? AND user_id=? AND full_name <=> ? AND mobile_number=? AND service_type=? AND priority=? AND issue_description=? AND created_by=? FOR UPDATE",
            values,
          );
          if (!same.length)
            throw fail(409, "Ticket request already used. Check the queue.");
        }
        return { ticket_number: number };
      });
    },
    async change(actor, source, id, body) {
      choice(source, ["complaint", "ticket"]);
      const next = choice(body?.state, Object.keys(states));
      if (
        !/^[1-9]\d{0,9}$/.test(String(id)) ||
        !Number.isSafeInteger(body.updated_at) ||
        typeof body.status !== "string" ||
        body.status.length > 32
      )
        reject();
      const meta = await metadata();
      const ticket = source === "ticket";
      if (ticket ? !meta.tickets : !meta.status || !meta.updated)
        throw fail(409, "Status updates unavailable.");
      return write(actor, "can_edit", async (conn) => {
        const table = ticket ? "support_tickets" : "complaints";
        const key = ticket ? "id" : meta.id;
        const column = ticket ? "status" : meta.status;
        const target = !ticket && next === "open" ? "Pending" : states[next];
        if (target === body.status) reject("Select a different status.");
        const close = ticket
          ? next === "closed"
            ? ",closed_at=CURRENT_TIMESTAMP,closed_by=?"
            : ",closed_at=NULL,closed_by=NULL"
          : "";
        const [result] = await conn.query(
          `UPDATE ${table} SET ${column}=?${close} WHERE ${key}=? AND ${column}=? AND UNIX_TIMESTAMP(updated_at)*1000=?`,
          [
            target,
            ...(ticket && next === "closed" ? [actor] : []),
            Number(id),
            body.status,
            body.updated_at,
          ],
        );
        if (!result.affectedRows)
          throw fail(409, "Ticket changed. Refresh and review it again.");
        return { source, id: Number(id), status: target };
      });
    },
  };
}
module.exports = { createAdminSupport, filters };
