if (!process.env.STATUS_PAGE_TEST_DATABASE_URL) {
  console.error(
    "STATUS_PAGE_TEST_DATABASE_URL must point to a disposable PostgreSQL 16 cluster with CREATE DATABASE permission. Each suite creates and drops its own database.",
  );
  process.exit(1);
}
