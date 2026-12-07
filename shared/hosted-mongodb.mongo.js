// Executed by mongosh inside the workspace MongoDB container.
const name = 'naytronHostedProvisioner';
const password = require('fs').readFileSync(0, 'utf8');
const actions = ['viewUser', 'listCollections', 'createUser', 'grantRole', 'dropUser', 'dropDatabase'];
const local = 'mongodb://127.0.0.1:' + process.env.DB_PORT + '/?directConnection=true';

try {
  const admin = new Mongo(local).getDB('admin');
  if (!admin.auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD).ok) {
    throw new Error('bootstrap authentication failed');
  }
  const hello = admin.runCommand({ hello: 1 });
  if (!hello.isWritablePrimary || !hello.setName) throw new Error('expected a writable replica set');

  const role = admin.getRole(name, { showPrivileges: true });
  if (!role) {
    admin.createRole({ role: name, privileges: [{ resource: { db: '', collection: '' }, actions }], roles: [] });
  } else {
    const [grant] = role.privileges;
    if (role.roles.length || role.privileges.length !== 1 ||
        grant.resource.db !== '' || grant.resource.collection !== '' ||
        grant.actions.slice().sort().join() !== actions.slice().sort().join()) {
      throw new Error('existing provisioner role differs');
    }
  }
  const user = admin.getUser(name);
  if (!user) {
    admin.createUser({ user: name, pwd: password, roles: [{ role: name, db: 'admin' }] });
  } else if (user.roles.length !== 1 || user.roles[0].db !== 'admin' || user.roles[0].role !== name) {
    throw new Error('existing provisioner user differs');
  }
  const provisioner = new Mongo(local).getDB('admin');
  if (!provisioner.auth(name, password).ok) throw new Error('stored provisioner password differs');
  print(encodeURIComponent(hello.setName));
} catch (error) {
  // Avoid printing driver command bodies, which may contain a password.
  const reason = error.codeName || (error.constructor === Error ? error.message : 'MongoDB command failed');
  console.error('Hosted MongoDB provisioning failed: ' + reason);
  quit(1);
}
