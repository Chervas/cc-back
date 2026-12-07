'use strict';

module.exports = (sequelize, types) => sequelize.define('GoogleAdsWorkspaceGoalMandate', {
  id: { type: types.BIGINT.UNSIGNED, primaryKey: true, autoIncrement: true, allowNull: false },
  request_id: { type: types.CHAR(36), allowNull: false },
  customer_id: { type: types.CHAR(10), allowNull: false },
  authorization: { type: types.JSON, allowNull: false },
  created_at: { type: types.DATE(3), allowNull: false },
}, {
  tableName: 'GoogleAdsWorkspaceGoalMandates', timestamps: false,
  indexes: [{ name: 'uq_google_workspace_goal_confirmation', unique: true, fields: ['customer_id', 'request_id'] }],
});
