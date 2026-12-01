'use strict';

module.exports = {
  async up(query, Sequelize) {
    await query.createTable('TreatmentPromotions', {
      id: { type: Sequelize.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
      public_id: { type: Sequelize.STRING(36), allowNull: false, unique: true },
      clinic_id: { type: Sequelize.INTEGER, allowNull: false },
      name: { type: Sequelize.STRING(100), allowNull: false },
      status: { type: Sequelize.STRING(16), allowNull: false, defaultValue: 'draft' },
      base_kind: { type: Sequelize.STRING(16), allowNull: false },
      base_id: { type: Sequelize.STRING(36), allowNull: false },
      benefit: { type: Sequelize.STRING(16), allowNull: false },
      price_mode: { type: Sequelize.STRING(16), allowNull: true },
      amount: { type: Sequelize.DECIMAL(12, 2), allowNull: true },
      starts_on: { type: Sequelize.DATEONLY, allowNull: false },
      ends_on: { type: Sequelize.DATEONLY, allowNull: false },
      redeem_until: { type: Sequelize.DATEONLY, allowNull: true },
      terms: { type: Sequelize.JSON, allowNull: true },
      version_number: { type: Sequelize.INTEGER.UNSIGNED, allowNull: false },
      request_key: { type: Sequelize.STRING(64), allowNull: true, unique: true },
      request_hash: { type: Sequelize.STRING(64), allowNull: true },
      created_by: { type: Sequelize.INTEGER, allowNull: false },
      updated_by: { type: Sequelize.INTEGER, allowNull: false },
      created_at: { type: Sequelize.DATE, allowNull: false },
      updated_at: { type: Sequelize.DATE, allowNull: false },
    });
    await query.addIndex('TreatmentPromotions', ['clinic_id', 'status', 'starts_on', 'ends_on'], { name: 'idx_treatment_promotions_clinic_period' });
  },
  async down(query) {
    await query.dropTable('TreatmentPromotions');
  },
};
