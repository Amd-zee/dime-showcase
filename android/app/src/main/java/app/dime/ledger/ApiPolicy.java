package app.dime.ledger;

import java.net.URI;

/** Pure policy, shared by native transport and its JVM tests. */
final class ApiPolicy {
    static String origin(String value, boolean debug) {
        URI endpoint = URI.create(value);
        boolean https = "https".equals(endpoint.getScheme());
        boolean loopback = debug && "http".equals(endpoint.getScheme()) && "127.0.0.1".equals(endpoint.getHost());
        if ((!https && !loopback) || endpoint.getHost() == null || endpoint.getUserInfo() != null ||
            endpoint.getQuery() != null || endpoint.getFragment() != null ||
            !(endpoint.getPath().isEmpty() || "/".equals(endpoint.getPath()))) throw new IllegalArgumentException("Invalid API origin");
        return endpoint.toString().replaceAll("/$", "");
    }
    static boolean allowed(String method, String path) {
        String id = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
        if ("GET".equals(method)) return path.matches("/(overview|balance|members|months|statements|auth/me|auth/sessions|auth/devices)") || path.matches("/statements/[0-9]{4}-[0-9]{2}") || path.matches("/entries/" + id + "/history");
        if ("POST".equals(method)) return path.matches("/(entries|entries/preview|auth/logout)");
        if ("PUT".equals(method)) return path.matches("/entries/" + id);
        return "DELETE".equals(method) && path.matches("/auth/(sessions|devices)/" + id);
    }
}
