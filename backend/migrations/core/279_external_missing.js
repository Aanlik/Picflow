// Keep the photo identity, feedback and retouch history when a NAS file disappears.
exports.up = async function up(knex) {
  if (!(await knex.schema.hasColumn('photos', 'external_missing_at'))) {
    await knex.schema.alterTable('photos', table => table.timestamp('external_missing_at').nullable());
  }
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('photos', table => table.dropColumn('external_missing_at'));
};
