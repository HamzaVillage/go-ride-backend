const test = require("node:test");
const assert = require("node:assert/strict");
const { filters, createAdminSupport } = require("../services/adminSupport");
const { randomUUID } = require("node:crypto");

test("support filters reject unknown options, invalid ranges and escape wildcards", () => {
  for (const q of [
    { source: "x" },
    { priority: "P0" },
    { sort: "DROP" },
    { status: "bad" },
    { from: "2026-02-30" },
    { from: "2026-04-01", to: "2026-03-31" },
    { date: "sql" },
  ])
    assert.throws(() => filters(q), { status: 400 });
  const f = filters({ q: "50%_", from: "2026-01-01", to: "2026-01-01" });
  assert.equal(f.args[0], "%50=%=_%");
  assert.deepEqual(f.args.slice(-2), [
    Date.parse("2025-12-31T19:00Z"),
    Date.parse("2026-01-01T19:00Z"),
  ]);
});
test("support mutations recheck the action inside the transaction", async () => {
  const conn = {
    async beginTransaction() {},
    async rollback() {},
    release() {},
    async query(sql) {
      if (sql.includes("FROM employee WHERE"))
        return [[{ emp_id: 8, account_type: "employee", is_active: 1 }]];
      if (sql.includes("FROM assign_role a"))
        return [[{ function_code: "07", can_view: 1 }]];
      throw Error(sql);
    },
  };
  const svc = createAdminSupport({
    getConnection: async () => conn,
    query: async () => [
      [
        { tbl: "complaints", col: "id" },
        { tbl: "support_tickets", col: "id" },
      ],
    ],
  });
  await assert.rejects(svc.verify(8, {}), { status: 403 });
  await assert.rejects(
    svc.change(8, "ticket", 1, {
      state: "resolved",
      status: "Open",
      updated_at: 1,
    }),
    { status: 403 },
  );
});

// The optional integration test uses connection-local temporary tables in an isolated test database.
test(
  "MariaDB support queue combines both sources, handles stale updates and idempotent creates",
  { skip: !process.env.SUPPORT_TEST_SOCKET },
  async (t) => {
    const db = await require("mysql2/promise").createConnection({
      socketPath: process.env.SUPPORT_TEST_SOCKET,
      user: require("node:os").userInfo().username,
      database: "test",
    });
    t.after(() => db.end());
    const query = (sql, args) => db.query(sql, args);
    for (const def of [
      "employee(emp_id INT, account_type VARCHAR(20),is_active INT,is_deleted INT)",
      "employee_franchise_access(employee_id INT,franchise_id INT)",
      "users(User_ID_Pk INT,User_Name VARCHAR(50),Mobile VARCHAR(20),Cnic VARCHAR(20),Role VARCHAR(10),AccountDeleted INT)",
      "drivers(User_ID_FK INT,phone VARCHAR(20),cnic VARCHAR(20))",
      "complaints(id INT,user_id INT,full_name VARCHAR(50),mobile_number VARCHAR(20),category VARCHAR(50),issue_description TEXT,status ENUM('Pending','In Progress','Resolved','Closed'),created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP)",
      "support_tickets(id INT AUTO_INCREMENT PRIMARY KEY,ticket_number VARCHAR(20) UNIQUE,user_id INT,full_name VARCHAR(50),mobile_number VARCHAR(20),service_type VARCHAR(50),priority ENUM('Low','Medium','High','Urgent','Emergency'),issue_description TEXT,status ENUM('Open','In Progress','Resolved','Closed') DEFAULT 'Open',created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,closed_at TIMESTAMP NULL,closed_by INT,created_by INT,staff_user_id INT,franchise_id VARCHAR(50))",
    ])
      await query("CREATE TEMPORARY TABLE " + def);
    await query("INSERT INTO employee VALUES (7,'superadmin',1,0)");
    await query(
      "INSERT INTO users VALUES (5,'Fixture','03001234567','12345-1234567-1','rider',0)",
    );
    await query(
      "INSERT INTO complaints (id,user_id,full_name,mobile_number,category,issue_description,status) VALUES (1,5,'Fixture','03001234567','Payment','Check fee','Pending')",
    );
    const svc = createAdminSupport({
      query: async () => [
        [
          ...["id", "status", "created_at", "updated_at"].map((col) => ({
            tbl: "complaints",
            col,
          })),
          { tbl: "support_tickets", col: "id" },
        ],
      ],
      getConnection: async () => ({
        query,
        beginTransaction: () => db.beginTransaction(),
        commit: () => db.commit(),
        rollback: () => db.rollback(),
        release() {},
      }),
    });
    const body = {
      phone: "+923001234567",
      cnic: "1234512345671",
      service: "Rider Support",
      priority: "Urgent",
      message: "Fare problem",
      user_id: 5,
      request_id: randomUUID(),
    };
    await assert.rejects(svc.verify(7, { ...body, cnic: "1234512345672" }), {
      status: 422,
    });
    assert.equal((await svc.verify(7, body)).user_id, 5);
    await assert.rejects(svc.create(7, { ...body, user_id: 6 }), {
      status: 409,
    });
    const ticket = await svc.create(7, body);
    assert.deepEqual(await svc.create(7, body), ticket);
    const page = await svc.list({ q: "+92 300-1234567", sort: "priority" });
    assert.equal(page.summary.open, 2);
    assert.equal(page.queries[0].source, "ticket");
    assert.equal(page.queries[1].source, "complaint");
    const change = {
      state: "resolved",
      status: "Pending",
      updated_at: page.queries[1].updated_at,
    };
    await svc.change(7, "complaint", 1, change);
    await assert.rejects(svc.change(7, "complaint", 1, change), {
      status: 409,
    });
    assert.equal(
      (await svc.list({ status: "resolved", category: "Payment" })).pagination
        .total,
      1,
    );
    await svc.change(7, "ticket", 1, {
      state: "closed",
      status: "Open",
      updated_at: page.queries[0].updated_at,
    });
    const closed = await svc.list({
      source: "ticket",
      priority: "Urgent",
      status: "closed",
    });
    assert.equal(closed.queries[0].closed_by, 7);
    await svc.change(7, "ticket", 1, {
      state: "open",
      status: "Closed",
      updated_at: closed.queries[0].updated_at,
    });
    assert.equal(
      (await svc.list({ q: ticket.ticket_number })).queries[0].closed_at,
      null,
    );
  },
);
