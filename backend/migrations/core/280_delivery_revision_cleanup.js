// A replacement and its cleanup intent commit together. Never infer ownership
// from filenames: proof images can be managed files too.
exports.up = async function up(knex) {
  if (await knex.schema.hasTable('delivery_revision_cleanup')) return;
  await knex.schema.createTable('delivery_revision_cleanup', t => {
    t.increments('id').primary();
    t.integer('event_id').notNullable().references('id').inTable('events').onDelete('CASCADE');
    t.integer('photo_id').notNullable().references('id').inTable('photos').onDelete('CASCADE');
    t.text('source_key').notNullable();
    t.timestamp('next_check').notNullable().defaultTo(knex.fn.now());
    t.index(['next_check', 'id']);
  });
};

exports.down = knex => knex.schema.dropTableIfExists('delivery_revision_cleanup');
