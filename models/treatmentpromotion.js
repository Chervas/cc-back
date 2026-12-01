'use strict';

module.exports = (sequelize, DataTypes) => sequelize.define('TreatmentPromotion', {
  id: { type: DataTypes.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true },
  public_id: { type: DataTypes.STRING(36), allowNull: false, unique: true },
  clinic_id: { type: DataTypes.INTEGER, allowNull: false },
  name: { type: DataTypes.STRING(100), allowNull: false },
  status: { type: DataTypes.STRING(16), allowNull: false, defaultValue: 'draft' },
  base_kind: { type: DataTypes.STRING(16), allowNull: false },
  base_id: { type: DataTypes.STRING(36), allowNull: false },
  benefit: { type: DataTypes.STRING(16), allowNull: false },
  price_mode: { type: DataTypes.STRING(16), allowNull: true },
  amount: { type: DataTypes.DECIMAL(12, 2), allowNull: true },
  starts_on: { type: DataTypes.DATEONLY, allowNull: false },
  ends_on: { type: DataTypes.DATEONLY, allowNull: false },
  redeem_until: { type: DataTypes.DATEONLY, allowNull: true },
  terms: { type: DataTypes.JSON, allowNull: true },
  version_number: { type: DataTypes.INTEGER.UNSIGNED, allowNull: false },
  request_key: { type: DataTypes.STRING(64), allowNull: true, unique: true },
  request_hash: { type: DataTypes.STRING(64), allowNull: true },
  created_by: { type: DataTypes.INTEGER, allowNull: false },
  updated_by: { type: DataTypes.INTEGER, allowNull: false },
}, { tableName: 'TreatmentPromotions', timestamps: true, underscored: true, createdAt: 'created_at', updatedAt: 'updated_at' });
